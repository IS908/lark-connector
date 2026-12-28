import type { JobFollowUp } from './job-follow-up.js';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { chatDirName } from '../domain/chat-files.js';
import type { AgentRegistry } from '../infra/agents/registry.js';
import type { Job } from '../infra/jobs/job-contracts.js';
import { isValidJobId, mutateJob, readJob } from '../infra/jobs/job-store.js';
import type { AgentTurnRunner, TurnOutcome } from './agent-turn-runner.js';
import { INLINE_IMAGES_NOTE, untrustedDataBlock } from './prompt-builder.js';
import { agentLabel, contextLabel, usageDetail } from './turn-summary.js';

export interface JobReport {
  type: 'job_result' | 'error_report' | 'job_message';
  text: string;
  /** For a report an agent run produced: `agent:model`, with the model the agent itself named when it did. */
  ranBy?: string;
  /** What that run's conversation holds (`📊 20.1k (2%)`), when the agent says: replies under the report continue it. */
  context?: string;
}

export interface JobDeliveryResult {
  status: 'sent' | 'failed' | 'target-gone';
  error?: string;
  /** The messages the report became, when it was sent. */
  messageIds?: string[];
}

/** Sends a job's report to its target chat. */
export interface JobDelivery {
  deliver(job: Job, report: JobReport): Promise<JobDeliveryResult>;
}

export interface JobRunResult {
  status: 'success' | 'failed' | 'skipped';
  report?: string;
  error?: string;
}

/** Delays before retrying a run whose process could not be started. */
const SPAWN_RETRY_DELAYS_MS = [30_000, 60_000, 120_000];
/** Subdirectory of the work directory root for job runs; chat directories are named after chat ids and cannot clash. */
const JOBS_WORKDIR = '_jobs';

/** The directory the runs of one task work in. */
export function jobWorkDir(agentCwd: string, jobId: string): string {
  return path.join(agentCwd, JOBS_WORKDIR, jobId);
}

function jobPrompt(job: Job, rules: string | null, chatDir: string | null, inlineImages = false): string {
  return [
    '[Scheduled task]',
    'You are running a scheduled task for a chat connector. Carry out the task described below and give the report as your final answer text.',
    'The connector delivers that text to the chat: do not try to send messages yourself, and do not describe how the report is delivered.',
    'Keep the report as short as the task allows. Markdown is supported.',
    ...(inlineImages ? [INLINE_IMAGES_NOTE] : []),
    // Same rules, same place as in a chat session: before anything a chat participant wrote.
    ...(rules?.trim() ? ['', '[Operator rules]', 'The operator of this machine requires every session to follow these rules:', rules.trim()] : []),
    // A run starts in a directory of its own; what the chat's agent produced is somewhere else.
    ...(chatDir ? ['', '[Chat files]', `The chat this task belongs to keeps its files in ${chatDir}. You can read them there; use absolute paths.`] : []),
    '',
    '[Task name]',
    untrustedDataBlock('scheduled-task-name', job.meta.name),
    '',
    '[Task]',
    untrustedDataBlock('scheduled-task', job.meta.prompt ?? ''),
  ].join('\n');
}

function failureReason(outcome: TurnOutcome): string {
  switch (outcome.failure) {
    case 'timeout': return `运行超时（${outcome.errorSummary ?? ''}）`;
    case 'empty-output': return '运行结束但没有任何输出';
    case 'agent-unavailable': return `${outcome.agentDisplayName} 当前不可用：${outcome.errorSummary ?? '原因未知'}`;
    case 'auth': return `${outcome.agentDisplayName} 需要重新登录`;
    case 'rate-limit': return `${outcome.agentDisplayName} 被限流或额度已用完`;
    case 'aborted': return '运行被终止';
    default: return (outcome.errorSummary ?? '原因未知').replace(/\s+/g, ' ').slice(0, 300);
  }
}

function errorReport(job: Job, reason: string): JobReport {
  return {
    type: 'error_report',
    text: [`定时任务「${job.meta.name}」这次没有成功。`, '', `原因：${reason}`, `任务 id：${job.meta.id}`, '', '任务仍然启用，下一次会照常运行。'].join('\n'),
  };
}

/** A report whose send was interrupted is sent again only this long after its run began: inside Feishu's one-hour de-duplication of the report's key. */
const RESEND_WINDOW_MS = 50 * 60_000;

/** What a reply under the report needs to continue the run that wrote it. */
type RunSession = Pick<JobFollowUp, 'agentId' | 'model' | 'sessionId' | 'cwd'>;
type Executed = { report: JobReport; ok: boolean; session?: RunSession };

/**
 * Runs one job: the agent run (or the fixed message), then the report — written to the job file
 * before it is sent, so a crash between the two does not lose it.
 *
 * What the job file says about a run: `queued` (claimed, waiting its turn, nothing has happened),
 * `started` (the agent run began), then `success` or `failed` with the report.
 */
export class JobRunner {
  private readonly config: Pick<AppConfig, 'agentCwd'>;
  private readonly runner: AgentTurnRunner;
  private readonly registry: AgentRegistry;
  private readonly delivery: JobDelivery;
  private readonly log: (line: string) => void;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly loadRules: () => Promise<string | null>;
  private readonly mayRun: (job: Job) => boolean;
  private readonly creatorLeft: ((job: Job) => Promise<boolean>) | null;
  private readonly followUp: ((input: JobFollowUp) => Promise<void>) | null;
  private readonly inlineImages: boolean;
  private readonly now: () => number;
  private readonly running = new Set<string>();
  private readonly inFlight = new Set<Promise<unknown>>();
  private stopping = false;
  /** Prompt jobs run one at a time, in the order they came due. */
  private promptLane: Promise<unknown> = Promise.resolve();

  constructor(deps: {
    config: Pick<AppConfig, 'agentCwd'>; runner: AgentTurnRunner; registry: AgentRegistry; delivery: JobDelivery;
    log?: (line: string) => void; sleep?: (ms: number) => Promise<void>;
    /** The operator's rules for every agent session. */
    loadRules?: () => Promise<string | null>;
    /** False when the job's creator may no longer use the bot; the job is then paused instead of run. */
    mayRun?: (job: Job) => boolean;
    /** True when the job's creator is no longer in the chat it reports to; the job is then paused instead of run. */
    creatorLeft?: (job: Job) => Promise<boolean>;
    /** Makes a sent report the start of a conversation with the agent that wrote it. */
    followUp?: (input: JobFollowUp) => Promise<void>;
    /** The delivery shows the local images a report names in place, so a run is told how to name them. */
    inlineImages?: boolean;
    now?: () => number;
  }) {
    this.config = deps.config;
    this.runner = deps.runner;
    this.registry = deps.registry;
    this.delivery = deps.delivery;
    this.log = deps.log ?? (() => {});
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.loadRules = deps.loadRules ?? (async () => null);
    this.mayRun = deps.mayRun ?? (() => true);
    this.creatorLeft = deps.creatorLeft ?? null;
    this.followUp = deps.followUp ?? null;
    this.inlineImages = deps.inlineImages ?? false;
    this.now = deps.now ?? Date.now;
  }

  isRunning(jobId: string): boolean {
    return this.running.has(jobId);
  }

  /**
   * Removes what a task's runs left in its work directory. Called when a task is created and when it is deleted:
   * a task's id comes from its name, so a new task must not start among the files of an earlier one.
   * Anything that is not a task id is ignored.
   */
  async clearWorkDir(jobId: string): Promise<void> {
    if (!isValidJobId(jobId)) return;
    const dir = jobWorkDir(this.config.agentCwd, jobId);
    await fs.rm(dir, { recursive: true, force: true }).catch((err) => this.log(`[jobs] could not clear the work directory of ${jobId}: ${err instanceof Error ? err.message : String(err)}`));
  }

  /** The process is shutting down: start nothing new. What is waiting stays `queued` for the next start. */
  stop(): void {
    this.stopping = true;
  }

  /** Resolves when every run started so far — including its delivery — has finished. */
  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  run(jobId: string, trigger: 'schedule' | 'manual'): Promise<JobRunResult> {
    if (this.running.has(jobId)) return Promise.resolve({ status: 'skipped', error: 'already running' });
    this.running.add(jobId);
    const run: Promise<JobRunResult> = this.runJob(jobId, trigger)
      .catch((err): JobRunResult => {
        this.log(`[jobs] run of ${jobId} failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`);
        return { status: 'failed', error: err instanceof Error ? err.message : String(err) };
      })
      .finally(() => {
        this.running.delete(jobId);
        this.inFlight.delete(run);
      });
    this.inFlight.add(run);
    return run;
  }

  private async runJob(jobId: string, trigger: 'schedule' | 'manual'): Promise<JobRunResult> {
    const job = await readJob(jobId);
    if (!job) return { status: 'failed', error: 'job not found' };
    if (job.meta.status !== 'active' && trigger === 'schedule') return { status: 'skipped', error: 'paused' };
    if (this.stopping) return { status: 'skipped', error: 'shutting down' };
    if (!this.mayRun(job)) {
      // The person who scheduled this can no longer talk to the bot; their job must not keep running as the machine's user.
      await mutateJob(jobId, (j) => {
        j.meta.status = 'paused';
        j.runtime.last_error = '创建者已不能使用机器人（不在允许名单内），任务已暂停。';
      });
      this.log(`[jobs] ${jobId} paused: its creator is no longer allowed to use the bot`);
      return { status: 'skipped', error: 'creator is no longer allowed' };
    }
    if (this.creatorLeft && await this.creatorLeft(job).catch(() => false)) {
      // Where the chat is what lets its members use the bot, leaving it ends that; so does the job.
      await mutateJob(jobId, (j) => {
        j.meta.status = 'paused';
        j.runtime.last_error = '创建者已不在这个会话里，任务已暂停。本实例的 owner 可以删除它，或由还在会话里的人重新创建。';
      });
      this.log(`[jobs] ${jobId} paused: its creator is no longer in the chat it reports to`);
      return { status: 'skipped', error: 'creator left the chat' };
    }

    const runId = randomUUID();
    const isPrompt = job.meta.type === 'prompt';
    const claimed = await mutateJob(jobId, (j) => {
      j.runtime.run_id = runId;
      // A prompt job has to wait for its turn; until then nothing has happened and it can safely be run again.
      j.runtime.run_status = isPrompt ? 'queued' : 'started';
      if (!isPrompt) j.runtime.last_run_at = new Date(this.now()).toISOString();
      j.runtime.report = null;
      j.runtime.report_type = null;
      j.runtime.report_ran_by = null;
      j.runtime.report_context = null;
      j.runtime.delivery_status = null;
      j.runtime.delivery_error = null;
    });
    if (!claimed) return { status: 'skipped', error: 'job was deleted' };

    const executed = isPrompt
      ? await this.inPromptLane(() => this.startPromptJob(jobId, runId, trigger))
      : { report: { type: 'job_message' as const, text: claimed.meta.content ?? '' }, ok: true };
    if ('skipped' in executed) return { status: 'skipped', error: executed.skipped };
    const { report, ok } = executed;
    const session = 'session' in executed ? executed.session : undefined;

    let ours = false;
    const recorded = await mutateJob(jobId, (j) => {
      if (j.runtime.run_id !== runId) return false; // superseded; leave the newer run's state alone
      ours = true;
      j.runtime.run_status = ok ? 'success' : 'failed';
      j.runtime.output_status = report.text.trim() ? 'generated' : 'empty';
      j.runtime.run_count = (j.runtime.run_count ?? 0) + 1;
      j.runtime.last_error = ok ? null : report.text.slice(0, 500);
      j.runtime.report = report.text;
      j.runtime.report_type = report.type;
      j.runtime.report_ran_by = report.ranBy ?? null;
      j.runtime.report_context = report.context ?? null;
      j.runtime.delivery_status = 'pending';
      return undefined;
    });
    if (!recorded || !ours) return { status: 'skipped', error: 'job was deleted or run again' }; // nothing to report to

    await this.deliver(jobId, recorded, report, session);
    return ok ? { status: 'success', report: report.text } : { status: 'failed', error: report.text };
  }

  /**
   * Puts right what a previous process left behind for one job: a run that was only waiting is made due
   * again; an interrupted run is reported as outcome-unknown and not repeated; a report that was written
   * but not sent is sent; a send that was in flight is repeated only while Feishu still de-duplicates it.
   */
  async recover(jobId: string): Promise<void> {
    const job = await readJob(jobId);
    if (!job || this.running.has(jobId)) return;
    const nowMs = this.now();
    if (job.runtime.run_status === 'queued') {
      await mutateJob(jobId, (j) => {
        if (j.runtime.run_status !== 'queued') return false;
        j.runtime.run_status = null;
        j.runtime.run_id = null;
        // Its slot was already taken off the schedule; put it back so the next scan runs it under the usual rules.
        if (!(Date.parse(j.runtime.next_run_at) <= nowMs)) j.runtime.next_run_at = new Date(nowMs).toISOString();
        return undefined;
      });
      return;
    }
    if (job.runtime.run_status === 'started') {
      const report = errorReport(job, '上次运行时进程中断，结果未知。这一次不会重跑。');
      let ours = false;
      const recorded = await mutateJob(jobId, (j) => {
        if (j.runtime.run_status !== 'started') return false;
        ours = true;
        j.runtime.run_status = 'failed';
        j.runtime.last_error = 'interrupted: outcome unknown';
        j.runtime.report = report.text;
        j.runtime.report_type = report.type;
        j.runtime.report_ran_by = null;
        j.runtime.report_context = null;
        j.runtime.delivery_status = 'pending';
        return undefined;
      });
      if (recorded && ours) await this.deliver(jobId, recorded, report);
      return;
    }
    const stored = (): JobReport | null => {
      if (!job.runtime.report) return null;
      const type = job.runtime.report_type === 'error_report' || job.runtime.report_type === 'job_message' ? job.runtime.report_type : 'job_result';
      return { type, text: job.runtime.report, ...(job.runtime.report_ran_by ? { ranBy: job.runtime.report_ran_by } : {}), ...(job.runtime.report_context ? { context: job.runtime.report_context } : {}) };
    };
    if (job.runtime.delivery_status === 'sending') {
      const report = stored();
      const startedAt = job.runtime.last_run_at ? Date.parse(job.runtime.last_run_at) : NaN;
      // The report's key is its run id, and Feishu drops a repeat of the same key for an hour: inside that window sending again cannot duplicate it.
      const resend = Boolean(report && job.runtime.run_id && Number.isFinite(startedAt) && nowMs - startedAt < RESEND_WINDOW_MS);
      await mutateJob(jobId, (j) => {
        if (j.runtime.delivery_status !== 'sending') return false;
        j.runtime.delivery_status = resend ? 'pending' : 'failed';
        if (!resend) j.runtime.delivery_error = '发送时进程中断，是否送达未知，没有重发';
        return undefined;
      });
      if (resend && report) await this.deliver(jobId, job, report);
      return;
    }
    if (job.runtime.delivery_status === 'pending') {
      const report = stored();
      if (report) await this.deliver(jobId, job, report);
    }
  }

  private async inPromptLane<T>(work: () => Promise<T>): Promise<T> {
    const previous = this.promptLane;
    let release!: () => void;
    this.promptLane = new Promise<void>((resolve) => { release = resolve; });
    await previous.catch(() => undefined);
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** Runs with the lane held: marks the run as started on the job as it is now, then runs the agent. */
  private async startPromptJob(jobId: string, runId: string, trigger: 'schedule' | 'manual'): Promise<Executed | { skipped: string }> {
    if (this.stopping) return { skipped: 'shutting down' }; // stays queued; the next start runs it
    const decision = { value: 'superseded' as 'run' | 'superseded' | 'paused' };
    const job = await mutateJob(jobId, (j) => {
      if (j.runtime.run_id !== runId) return false;
      if (j.meta.status !== 'active' && trigger === 'schedule') {
        decision.value = 'paused';
        j.runtime.run_status = null;
        return undefined;
      }
      decision.value = 'run';
      j.runtime.run_status = 'started';
      j.runtime.last_run_at = new Date(this.now()).toISOString();
      return undefined;
    });
    if (!job) return { skipped: 'job was deleted' };
    if (decision.value !== 'run') return { skipped: decision.value === 'paused' ? 'paused' : 'run again meanwhile' };

    // `job` is the definition as it is now, not as it was when the run was queued.
    const agentId = job.meta.agent;
    // The task belongs to a chat, so its runs may read what that chat's agent left in the chat's work directory.
    const chatDir = path.join(this.config.agentCwd, chatDirName(job.meta.origin_chat_id));
    const chatDirs = await fs.stat(chatDir).then((s) => (s.isDirectory() ? [chatDir] : []), () => []);
    const sandbox = this.registry.effectiveSandbox(agentId);
    const prompt = jobPrompt(job, await this.loadRules(), chatDirs[0] ?? null, this.inlineImages && sandbox !== 'read-only');
    const cwd = jobWorkDir(this.config.agentCwd, job.meta.id);
    let outcome: TurnOutcome;
    for (let attempt = 0; ; attempt++) {
      outcome = await this.runner.runOnce({
        agentId,
        model: job.meta.model ?? null,
        prompt,
        sandbox,
        cwd,
        extraReadableDirs: chatDirs,
      });
      // Only "the process never started" is retried: nothing can have happened yet.
      if (outcome.failure !== 'spawn' || attempt >= SPAWN_RETRY_DELAYS_MS.length || this.stopping) break;
      await this.sleep(SPAWN_RETRY_DELAYS_MS[attempt]);
    }
    // Cut short by our own shutdown: leave it `started`, so the next start tells the chat that its outcome is unknown.
    if (this.stopping && outcome.failure === 'aborted') return { skipped: 'interrupted by shutdown' };
    const session: RunSession = { agentId, model: job.meta.model ?? null, sessionId: outcome.sessionId ?? null, cwd };
    const context = contextLabel(outcome.usage);
    const by = { ranBy: agentLabel(outcome.agentId, outcome.model), ...(context ? { context } : {}) };
    this.log(`[jobs] ${job.meta.id} run done agent=${outcome.agentId} model=${outcome.model ?? 'default'} ok=${outcome.ok} ${usageDetail(outcome.usage)} ms=${outcome.durationMs}`);
    if (outcome.ok) return { report: { type: 'job_result', text: outcome.text, ...by }, ok: true, session };
    this.log(`[jobs] ${job.meta.id} failed: ${outcome.failure ?? 'unknown'}`);
    return { report: { ...errorReport(job, failureReason(outcome)), ...by }, ok: false, session };
  }

  private async deliver(jobId: string, job: Job, report: JobReport, session?: RunSession): Promise<void> {
    // Marked before the network call: if the process dies mid-send, the next start knows not to repeat it.
    const claimed = await mutateJob(jobId, (j) => {
      if (j.runtime.delivery_status !== 'pending') return false;
      j.runtime.delivery_status = 'sending';
      return undefined;
    });
    if (!claimed || claimed.runtime.delivery_status !== 'sending') return;

    let result: JobDeliveryResult;
    try {
      result = await this.delivery.deliver(job, report);
    } catch (err) {
      result = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
    }
    await mutateJob(jobId, (j) => {
      j.runtime.delivery_status = result.status === 'sent' ? 'sent' : 'failed';
      j.runtime.delivery_error = result.status === 'sent' ? null : (result.error ?? 'delivery failed');
      if (result.status === 'target-gone') {
        // Nobody can receive this job's reports any more; stop running it until its owner looks.
        j.meta.status = 'paused';
        j.runtime.last_error = `目标会话不可用，任务已暂停：${result.error ?? ''}`.slice(0, 500);
      }
    });
    if (result.status !== 'sent') this.log(`[jobs] delivery for ${jobId}: ${result.status}${result.error ? ` (${result.error.slice(0, 200)})` : ''}`);
    // Only a report that was just sent by the run that wrote it: one recovered after a restart has no session to offer.
    if (result.status === 'sent' && session?.sessionId && result.messageIds?.length && this.followUp) {
      await this.followUp({ chatId: job.meta.target_chat_id, messageIds: result.messageIds, jobId: job.meta.id, jobName: job.meta.name, ...session })
        .catch((err) => this.log(`[jobs] replies under the report of ${jobId} will not continue its run: ${err instanceof Error ? err.message : String(err)}`));
    }
  }
}
