import type { Job } from '../infra/jobs/job-contracts.js';
import { getFeishuApiCode } from '../infra/lark/feishu-retry.js';
import type { InlineImageResolver } from '../infra/actions/inline-images.js';
import type { ReplyRequest, ReplySendResult } from '../infra/lark/reply-sender.js';
import type { JobDelivery, JobDeliveryResult, JobReport } from './job-runner.js';
import { createPatience, networkFailureKind } from './send-patience.js';
import { agentLabel } from './turn-summary.js';

const MAX_ATTEMPTS = 5;
const FIRST_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_DELAY_MS = 5 * 60_000;

/** Rate limiting: the request was refused before anything was sent, so sending again is safe. */
const RATE_LIMIT_API_CODES = new Set([99991400, 230020]);
/** The bot is not in the chat, may not message this user, or has lost the permission. */
const TARGET_GONE_API_CODES = new Set([230002, 230013, 99991672]);

type Failure = 'retry' | 'target-gone' | 'failed';

function classify(err: unknown): Failure {
  const anyErr = err as { response?: { status?: number }; status?: number } | null;
  const status = anyErr?.response?.status ?? anyErr?.status;
  const apiCode = getFeishuApiCode(err);
  const message = err instanceof Error ? err.message : String(err);
  if (status === 429 || (apiCode !== null && RATE_LIMIT_API_CODES.has(apiCode)) || /rate limit|frequency limit|too many requests/i.test(message)) return 'retry';
  if ((apiCode !== null && TARGET_GONE_API_CODES.has(apiCode)) || status === 403 || status === 404) return 'target-gone';
  // Everything else is not sent again here. A failure on the network — timeouts, 5xx and dropped connections
  // among them, where the message may have arrived — is looked at by the caller: a report with an id can be repeated.
  return 'failed';
}

function requestFor(job: Job, report: JobReport): ReplyRequest {
  // `agent:model · task name · task id · 📊 context`. A report that does not say who ran it (one written
  // after an interrupted run) is labelled from the task's own definition and has no context size.
  const footer = [
    report.ranBy ?? agentLabel(job.meta.agent, job.meta.model || null), job.meta.name, job.meta.id,
    ...(report.context ? [report.context] : []),
  ].join(' · ');
  const base: ReplyRequest = report.type === 'job_message'
    ? { chat_id: job.meta.target_chat_id, text: report.text, format: 'text', routing: 'standalone' }
    : { chat_id: job.meta.target_chat_id, text: report.text, format: 'card', footer, routing: 'standalone' };
  // One key per run: if the same report is ever sent twice, Feishu drops the second copy.
  return job.runtime.run_id ? { ...base, idempotencyKey: `job:${job.meta.id}:${job.runtime.run_id}` } : base;
}

/** Sends job reports to their target chat: results and error reports as cards, fixed messages as plain text. */
export function createJobDelivery(deps: {
  sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
  /**
   * With both: a result may show pictures in place. The local images it names as `![caption](path)` are
   * checked as files sent from the task's own work directory, which `workDir` gives.
   */
  inlineImages?: InlineImageResolver;
  workDir?: (job: Job) => string;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Whether Feishu can be reached: a report that failed on the network waits for it before it is sent again. */
  online?: () => Promise<boolean>;
  now?: () => number;
}): JobDelivery {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return {
    async deliver(job, report): Promise<JobDeliveryResult> {
      const base = requestFor(job, report);
      // Only what the agent wrote: an error report or a fixed message is the connector's or the creator's own text.
      const resolved = report.type === 'job_result' && deps.inlineImages && deps.workDir
        ? await deps.inlineImages(report.text, { cwd: deps.workDir(job) }).catch(() => null)
        : null;
      if (resolved?.problems.length) deps.log?.(`[jobs] ${resolved.problems.length} image(s) of the report of ${job.meta.id} not sent: ${resolved.problems.join(' | ').slice(0, 300)}`);
      const request = resolved?.images.length ? { ...base, inlineImages: resolved.images } : base;
      try {
        return await send(request);
      } finally {
        await resolved?.cleanup();
      }
    },
  };

  async function send(asked: ReplyRequest): Promise<JobDeliveryResult> {
    // What Feishu confirmed is kept across the tries: a part that arrived is not sent again.
    const request: ReplyRequest = asked.idempotencyKey ? { ...asked, delivered: new Map() } : asked;
    let delay = FIRST_RETRY_DELAY_MS;
    // Only a report with an id can be repeated after a failure on the network: Feishu drops the repeat of a
    // part that did arrive. That holds for a failure that was only reported, after some parts went out, too.
    const patience = request.idempotencyKey
      ? createPatience({ online: deps.online, sleep, now: deps.now, firstDelayMs: FIRST_RETRY_DELAY_MS, maxDelayMs: MAX_RETRY_DELAY_MS })
      : null;
    for (let refusals = 0; ;) {
      let failure: Failure;
      let error: string;
      let thrown: unknown;
      try {
        const result = await deps.sendReply(request);
        if (!result.isError && result.sentCount > 0) {
          if (patience && patience.waitedMs() > 0) deps.log?.(`[jobs] a report went out ${Math.round(patience.waitedMs() / 1000)}s late: the network was not there when it was ready`);
          return { status: 'sent', ...(result.messageIds?.length ? { messageIds: result.messageIds } : {}) };
        }
        // A reported (not thrown) failure can follow a partial send: without an id it is never repeated.
        failure = 'failed';
        error = (result.errorText ?? result.statusText ?? 'nothing was sent').slice(0, 300);
        thrown = result.isError ? error : null;
      } catch (err) {
        failure = classify(err);
        error = (err instanceof Error ? err.message : String(err)).slice(0, 300);
        thrown = err;
      }
      if (failure === 'target-gone') return { status: 'target-gone', error };
      if (failure === 'retry') {
        if (++refusals >= MAX_ATTEMPTS) return { status: 'failed', error };
        await sleep(delay);
        delay = Math.min(delay * 2, MAX_RETRY_DELAY_MS);
        continue;
      }
      const network = patience ? networkFailureKind(thrown) : null;
      if (!patience || !network) return { status: 'failed', error };
      const next = await patience.afterFailure(network);
      if (next === 'outcome-unknown') return { status: 'failed', error: `是否送达未知，已过了可以安全重发的时间，没有再发（${error}）`.slice(0, 300) };
      if (next === 'too-long') return { status: 'failed', error: `一直没有网络，没能送达（${error}）`.slice(0, 300) };
    }
  }
}
