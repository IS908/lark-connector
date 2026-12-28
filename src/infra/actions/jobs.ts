// Action shapes follow codex-lark-plugin v2.22.0: src/codex-exec-action-schemas.ts (job actions); the handlers are new.
import { z } from 'zod';
import { isSafeModelName } from '../../domain/model-name.js';
import type { Job } from '../jobs/job-contracts.js';
import {
  createJob, deleteJob, formatJobNextRun, getVisibleJob, listVisibleJobs, resolveJobReference, updateJob, upsertJob,
  type JobServiceError,
} from '../jobs/job-service.js';
import { jobTimezone, listAllJobs, SUPPORTED_SCHEDULE_FORMAT_HINT } from '../jobs/job-store.js';
import type { ActionContext, ActionHandler, ActionResult, ParsedAction } from './action-channel.js';

export interface JobActionDeps {
  /** The agent and model the conversation this turn belongs to is using right now. */
  currentTarget(ctx: ActionContext): Promise<{ agentId: string; modelName: string | null }>;
  /** True when a job may be given to this agent: it exists, is enabled and available. */
  isUsableAgent(agentId: string): boolean;
  /** The ids a task can be given to. With none, the option is not offered. */
  usableAgents?(): string[];
  /** Starts a run in the background. */
  startRun(jobId: string): 'started' | 'already-running';
  /** True for the person who operates this instance: they can see and manage every job, so a job never outlives everyone who could stop it. */
  isOwner?(senderId: string): boolean;
  /**
   * Removes what the runs of a task left in its work directory. A task's id comes from its name, so without this
   * a new task with the name of a deleted one would start among the old one's files.
   */
  clearWorkDir?(jobId: string): Promise<void>;
}

const reference = { job_id: z.string().min(1).optional(), name: z.string().min(1).optional() };
const definition = {
  name: z.string().min(1).max(100),
  job_type: z.enum(['prompt', 'message']),
  schedule: z.string().min(1),
  timezone: z.string().min(1).optional(),
  prompt: z.string().optional(),
  content: z.string().optional(),
  model: z.string().optional(),
  agent: z.string().min(1).optional(),
};
// Strict objects: a field the connector does not know — such as a target chat — fails the action instead of being ignored.
const Schemas = {
  create_job: z.strictObject({ type: z.literal('create_job'), ...definition }),
  upsert_job: z.strictObject({ type: z.literal('upsert_job'), ...definition, status: z.enum(['active', 'paused']).optional() }),
  list_jobs: z.strictObject({ type: z.literal('list_jobs'), status: z.enum(['active', 'paused', 'all']).optional() }),
  get_job: z.strictObject({ type: z.literal('get_job'), ...reference }),
  run_job: z.strictObject({ type: z.literal('run_job'), ...reference }),
  disable_job: z.strictObject({ type: z.literal('disable_job'), ...reference }),
  delete_job: z.strictObject({ type: z.literal('delete_job'), ...reference }),
  update_job: z.strictObject({
    type: z.literal('update_job'), ...reference,
    new_name: z.string().min(1).max(100).optional(),
    status: z.enum(['active', 'paused']).optional(),
    schedule: z.string().min(1).optional(),
    timezone: z.string().min(1).optional(),
    prompt: z.string().optional(),
    content: z.string().optional(),
    model: z.string().optional(),
  }),
};
type JobActionType = keyof typeof Schemas;

const POSTED = 'The connector posts the result to the chat after you finish; you will not see it yourself.';
const BY = 'Name the task with "job_id" (preferred) or "name".';
const USAGE: Record<JobActionType, string> = {
  create_job: [
    '{"type":"create_job","name":"Daily digest","job_type":"prompt","schedule":"daily at 09:00","prompt":"what to do on every run"}',
    '— creates a recurring scheduled task that reports to this chat. "job_type":"prompt" runs an agent with "prompt" on every run and posts its answer;',
    '"job_type":"message" posts the fixed text in "content" instead.',
    `Schedules: ${SUPPORTED_SCHEDULE_FORMAT_HINT.replace(/^Use a supported recurring format such as /, '')} One-off times are not supported.`,
    'Optional: "timezone" (IANA name), "model". Write the prompt so that it makes sense on its own: a run starts without this conversation, in a directory of its own. It can read this chat\'s work directory; name files there by absolute path.',
    'Each run is separate from the others. Someone who replies to a report in the chat continues that one run with the agent that wrote it.',
  ].join(' '),
  upsert_job: '{"type":"upsert_job","name":"Daily digest","job_type":"prompt","schedule":"daily at 09:00","prompt":"…"} — like create_job, but replaces the definition if the sender already has a task with this name. Optional "status":"active"|"paused".',
  list_jobs: `{"type":"list_jobs"} — lists the scheduled tasks visible in this chat (optional "status":"active"|"paused"|"all"). ${POSTED}`,
  get_job: `{"type":"get_job","job_id":"…"} — shows one scheduled task in detail. ${BY} ${POSTED}`,
  run_job: `{"type":"run_job","job_id":"…"} — runs a scheduled task once now, in the background; its report arrives in its chat as usual. ${BY}`,
  update_job: `{"type":"update_job","job_id":"…","schedule":"every 2h"} — changes a scheduled task. ${BY} Changeable: "new_name", "status" ("active" resumes, "paused" pauses), "schedule", "timezone", "prompt", "content", "model".`,
  disable_job: `{"type":"disable_job","job_id":"…"} — pauses a scheduled task. ${BY}`,
  delete_job: `{"type":"delete_job","job_id":"…"} — deletes a scheduled task for good. ${BY}`,
};

const fail = (message: string): ActionResult => ({ ok: false, message });
const done = (message: string, notice: string): ActionResult => ({ ok: true, message, notice });

/** What the user is told when the job service refuses. Never names another person. */
function refusal(error: JobServiceError): ActionResult {
  switch (error.code) {
    case 'owner_mismatch': return fail('只有任务的创建者可以这样做。');
    case 'job_not_found':
    case 'job_not_visible': return fail('没有找到这个定时任务。');
    case 'ambiguous_reference': return fail('有多个任务匹配这个名字，请改用任务 id。');
    case 'job_limit_reached': return fail('定时任务数量已达上限，先删除不用的任务。');
    case 'job_exists': return fail('已经有同名的定时任务。请换一个名字，或者修改已有的那个。');
    case 'unknown_agent': return fail(error.message);
    default: return fail(error.message);
  }
}

function line(job: Job): string {
  const state = job.meta.status === 'active' ? `下一次 ${formatJobNextRun(job)}` : '已暂停';
  return `「${job.meta.name}」（${job.meta.id}）· ${job.meta.schedule_human}（${jobTimezone(job.meta)}）· ${state}`;
}

function details(job: Job, bodyReadable: boolean): string {
  const runner = job.meta.type === 'prompt' ? `${job.meta.agent}${job.meta.model ? ` · ${job.meta.model}` : ''}` : null;
  const body = job.meta.type === 'message' ? job.meta.content : job.meta.prompt;
  return [
    line(job),
    job.meta.type === 'prompt' ? `类型：每次运行 agent（${runner}）` : '类型：固定消息',
    `上一次运行：${job.runtime.last_run_at ? formatJobNextRun({ ...job, runtime: { ...job.runtime, next_run_at: job.runtime.last_run_at } }) : '还没有运行过'}`
      + (job.runtime.run_status ? `（${job.runtime.run_status === 'success' ? '成功' : job.runtime.run_status === 'failed' ? '失败' : job.runtime.run_status === 'queued' ? '排队中' : '运行中'}）` : ''),
    ...(job.runtime.last_error ? [`最近的错误：${job.runtime.last_error.replace(/\s+/g, ' ').slice(0, 200)}`] : []),
    // A run can succeed and its report still not arrive; without this line such a run reads as a plain success.
    ...(job.runtime.delivery_status === 'sending' ? ['上一次的报告还没有送达：正在发送，没有网络时会等联网后再发。'] : []),
    ...(job.runtime.delivery_status === 'failed' ? [`上一次的报告没有送达：${(job.runtime.delivery_error ?? '原因未知').replace(/\s+/g, ' ').slice(0, 200)}`] : []),
    ...(bodyReadable && body ? ['', job.meta.type === 'prompt' ? '任务内容：' : '消息内容：', body] : []),
    ...(!bodyReadable ? ['', '任务内容只有创建者可以查看。'] : []),
  ].join('\n');
}

/** Lets an agent manage scheduled jobs on behalf of the sender of the turn. */
export function jobActionHandlers(deps: JobActionDeps): ActionHandler[] {
  const agentIds = deps.usableAgents?.() ?? [];
  // Offered only when there is a choice to make; the ids are this connector's own, never a participant's text.
  const agentOption = agentIds.length > 1
    ? ` Optional "agent": which agent runs the task, one of ${agentIds.join(', ')}. Leave it out unless the user asks for a particular one; the default is the agent of this conversation.`
    : '';
  const scope = (ctx: ActionContext) => ({ caller: ctx.senderId, chatId: ctx.chatId, isPrivateChat: ctx.chatType === 'p2p' });
  const isOwner = (ctx: ActionContext): boolean => deps.isOwner?.(ctx.senderId) === true;
  /**
   * The owner's reach over every job on the instance holds in the owner's own direct chat only. In a group
   * the agent reads what other members wrote, and must not be able to show or remove, on their word, a job
   * that has nothing to do with that group. There the owner sees what any member sees, and may stop it.
   */
  const reachesEverything = (ctx: ActionContext): boolean => isOwner(ctx) && ctx.chatType === 'p2p';

  /** A job the sender can see from this chat and owns. Jobs they cannot see are reported as missing. */
  async function owned(ref: { job_id?: string; name?: string }, ctx: ActionContext): Promise<{ job: Job } | { refused: ActionResult }> {
    if (!ref.job_id && !ref.name) return { refused: fail('job_id or name is required.') };
    if (reachesEverything(ctx)) {
      const any = await resolveJobReference({ jobId: ref.job_id, name: ref.name });
      return any.ok ? { job: any.job } : { refused: refusal(any) };
    }
    const found = await getVisibleJob({ ...scope(ctx), reference: { jobId: ref.job_id, name: ref.name } });
    if (!found.ok) return { refused: refusal(found) };
    if (found.job.meta.created_by !== ctx.senderId && !isOwner(ctx)) return { refused: fail('只有任务的创建者或本实例的 owner 可以这样做。') };
    // What is seen from a chat can be a copy without its body; what is acted on is the job itself.
    const full = await resolveJobReference({ jobId: found.job.meta.id });
    return full.ok ? { job: full.job } : { refused: refusal(full) };
  }

  async function define(action: z.infer<typeof Schemas.create_job> | z.infer<typeof Schemas.upsert_job>, ctx: ActionContext): Promise<ActionResult> {
    if (action.model !== undefined && !isSafeModelName(action.model)) return fail('Invalid model name.');
    if (action.type === 'upsert_job') {
      // Replacing is for the sender's own job in this chat. Anything else with this name is left alone.
      const existing = await resolveJobReference({ name: action.name });
      if (!existing.ok && existing.code === 'ambiguous_reference') return refusal(existing);
      if (existing.ok && existing.job.meta.created_by !== ctx.senderId) return fail('这个名字已被另一个定时任务占用，请换一个名字。');
      if (existing.ok && existing.job.meta.target_chat_id !== ctx.chatId) return fail('同名的定时任务属于另一个会话。请到那个会话里修改，或者换一个名字。');
    }
    const current = await deps.currentTarget(ctx);
    const agent = action.agent ?? current.agentId;
    // A model belongs to an agent: the conversation's model is only carried over when its agent is.
    const model = action.model ?? (agent === current.agentId ? current.modelName ?? undefined : undefined);
    const input = {
      name: action.name, type: action.job_type, schedule: action.schedule, timezone: action.timezone, prompt: action.prompt, content: action.content,
      // A job always reports to the chat it was created in; an agent cannot point it at another chat.
      targetChatId: ctx.chatId, originChatId: ctx.chatId, caller: ctx.senderId, agent, model, isKnownAgent: deps.isUsableAgent,
    };
    const result = action.type === 'create_job'
      ? await createJob(input)
      : await upsertJob({ ...input, ...(action.status ? { status: action.status } : {}) });
    if (!result.ok) return refusal(result);
    const replaced = 'created' in result && !result.created;
    if (!replaced) await deps.clearWorkDir?.(result.job.meta.id);
    const verb = replaced ? '已更新' : '已创建';
    const by = result.job.meta.type === 'prompt' ? `由 ${result.job.meta.agent}${result.job.meta.model ? ` · ${result.job.meta.model}` : ''} 执行，` : '';
    return done(`${action.type} ${result.job.meta.id}`, `${verb}定时任务 ${line(result.job)}\n${by}结果发到本会话。`);
  }

  const handlers: { [T in JobActionType]: (action: z.infer<(typeof Schemas)[T]>, ctx: ActionContext) => Promise<ActionResult> } = {
    create_job: define,
    upsert_job: define,
    async list_jobs(action, ctx) {
      if (isOwner(ctx) && ctx.chatType === 'p2p') {
        // The operator's own direct chat shows every job on the instance, with who created it and where it reports.
        const all = (await listAllJobs()).filter((job) => !action.status || action.status === 'all' || job.meta.status === action.status);
        if (all.length === 0) return done('list_jobs: 0', '这个实例上没有定时任务。');
        const whose = (job: Job): string => (job.meta.created_by === ctx.senderId ? '' : ` · 创建者 ${job.meta.created_by}`) + ` · 发到 ${job.meta.target_chat_id}`;
        return done(`list_jobs: ${all.length}`, [`全部定时任务（${all.length} 个）：`, ...all.map((job) => `- ${line(job)}${whose(job)}`)].join('\n'));
      }
      const result = await listVisibleJobs({ ...scope(ctx), status: action.status ?? 'all' });
      if (!result.ok) return refusal(result);
      if (result.jobs.length === 0) return done('list_jobs: 0', '这里没有定时任务。');
      return done(`list_jobs: ${result.jobs.length}`, [`定时任务（${result.jobs.length} 个）：`, ...result.jobs.map((job) => `- ${line(job)}`)].join('\n'));
    },
    async get_job(action, ctx) {
      if (!action.job_id && !action.name) return fail('job_id or name is required.');
      if (reachesEverything(ctx)) {
        const any = await resolveJobReference({ jobId: action.job_id, name: action.name });
        return any.ok ? done(`get_job ${any.job.meta.id}`, details(any.job, true)) : refusal(any);
      }
      const result = await getVisibleJob({ ...scope(ctx), reference: { jobId: action.job_id, name: action.name } });
      if (!result.ok) return refusal(result);
      return done(`get_job ${result.job.meta.id}`, details(result.job, result.bodyReadable));
    },
    async run_job(action, ctx) {
      const target = await owned(action, ctx);
      if ('refused' in target) return target.refused;
      if (deps.startRun(target.job.meta.id) === 'already-running') return fail(`定时任务「${target.job.meta.name}」正在运行，等它结束后再试。`);
      return done(`run_job ${target.job.meta.id}`, `已开始运行「${target.job.meta.name}」，结果稍后发到它的会话。`);
    },
    async update_job(action, ctx) {
      if (action.model !== undefined && action.model !== '' && !isSafeModelName(action.model)) return fail('Invalid model name.');
      const target = await owned(action, ctx);
      if ('refused' in target) return target.refused;
      const result = await updateJob({
        caller: target.job.meta.created_by, reference: { jobId: target.job.meta.id }, expectedCreatedAt: target.job.meta.created_at,
        updates: {
          ...(action.new_name !== undefined ? { name: action.new_name } : {}), ...(action.status !== undefined ? { status: action.status } : {}),
          ...(action.schedule !== undefined ? { schedule: action.schedule } : {}), ...(action.timezone !== undefined ? { timezone: action.timezone } : {}),
          ...(action.prompt !== undefined ? { prompt: action.prompt } : {}), ...(action.content !== undefined ? { content: action.content } : {}),
          ...(action.model !== undefined ? { model: action.model } : {}),
        },
      });
      if (!result.ok) return refusal(result);
      return done(`update_job ${result.job.meta.id}`, `已更新定时任务 ${line(result.job)}`);
    },
    async disable_job(action, ctx) {
      const target = await owned(action, ctx);
      if ('refused' in target) return target.refused;
      const result = await updateJob({ caller: target.job.meta.created_by, reference: { jobId: target.job.meta.id }, updates: { status: 'paused' } });
      if (!result.ok) return refusal(result);
      return done(`disable_job ${result.job.meta.id}`, `已暂停定时任务「${result.job.meta.name}」（${result.job.meta.id}）。`);
    },
    async delete_job(action, ctx) {
      const target = await owned(action, ctx);
      if ('refused' in target) return target.refused;
      const result = await deleteJob({ caller: target.job.meta.created_by, reference: { jobId: target.job.meta.id } });
      if (!result.ok) return refusal(result);
      await deps.clearWorkDir?.(result.jobId);
      return done(`delete_job ${result.jobId}`, `已删除定时任务「${target.job.meta.name}」（${result.jobId}）。`);
    },
  };

  return (Object.keys(Schemas) as JobActionType[]).map((type): ActionHandler => ({
    type,
    // A task reports to the conversation that created it, and a comment thread cannot take a report.
    chatOnly: true,
    // A task runs on the conversation's agent, so it is that agent's to create.
    conversationAgentOnly: true,
    usage: USAGE[type] + (type === 'create_job' || type === 'upsert_job' ? agentOption : ''),
    async handle(raw: ParsedAction, ctx: ActionContext): Promise<ActionResult> {
      const parsed = Schemas[type].safeParse(raw);
      if (!parsed.success) return fail(`Invalid ${type} action: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'action'}: ${i.message}`).join('; ')}`);
      try {
        return await (handlers[type] as (action: unknown, ctx: ActionContext) => Promise<ActionResult>)(parsed.data, ctx);
      } catch (err) {
        return fail(`${type} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  }));
}
