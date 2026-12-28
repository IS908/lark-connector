// Ported from codex-lark-plugin v2.22.0: src/job-service.ts
import { appConfig } from '../../config.js';
import { assertSafeChatId } from './job-chat-id.js';
import {
  computeNextRun,
  createInitialJobRuntime,
  deleteJob as deleteJobFile,
  expandSchedule,
  formatCronDateTime,
  jobExists,
  jobTimezone,
  listAllJobs,
  mutateJob,
  normalizeJobTimezone,
  readJob,
  shortestScheduleGapMs,
  jobIdForName,
  writeJob,
  type Job,
  type JobMeta,
} from './job-store.js';

export type JobReference = {
  jobId?: string;
  name?: string;
};

export type JobServiceErrorCode =
  | 'missing_prompt'
  | 'missing_content'
  | 'invalid_target_chat_id'
  | 'unknown_agent'
  | 'invalid_timezone'
  | 'invalid_schedule'
  | 'schedule_too_frequent'
  | 'job_limit_reached'
  | 'job_exists'
  | 'job_not_found'
  | 'job_not_visible'
  | 'ambiguous_reference'
  | 'owner_mismatch'
  | 'stale_job';

export type JobServiceError = {
  ok: false;
  code: JobServiceErrorCode;
  message: string;
  jobId?: string;
  owner?: string;
};

export type JobServiceResult<T> = ({ ok: true } & T) | JobServiceError;

type JobDefinitionInput = {
  name: string;
  type: JobMeta['type'];
  schedule: string;
  timezone?: string;
  prompt?: string;
  content?: string;
  targetChatId: string;
  /** Id of the agent that runs the job. Required for both job types. */
  agent: string;
  model?: string;
};

type NormalizedJobDefinition = {
  id: string;
  cron: string;
  scheduleHuman: string;
  timezone: string;
  nextRunAt: string;
};

type NewJobFileInput = JobDefinitionInput & {
  caller: string;
  originChatId: string;
  status?: JobMeta['status'];
  /** Whether `agent` names an agent this instance knows. Supplied by the caller, which owns the agent registry. */
  isKnownAgent: (id: string) => boolean;
};

export type CreateJobInput = NewJobFileInput;

export type ListVisibleJobsInput = {
  caller: string;
  chatId: string;
  isPrivateChat: boolean;
  status?: JobMeta['status'] | 'all';
};

export type GetVisibleJobInput = {
  caller: string;
  chatId: string;
  isPrivateChat: boolean;
  reference: JobReference;
};

export type UpdateJobInput = {
  caller: string;
  reference: JobReference;
  expectedCreatedAt?: string;
  updates: {
    name?: string;
    status?: JobMeta['status'];
    schedule?: string;
    timezone?: string;
    prompt?: string;
    content?: string;
    model?: string;
  };
};

export type DeleteJobInput = {
  caller: string;
  reference: JobReference;
};

export type UpsertJobInput = NewJobFileInput;

function serviceError(
  code: JobServiceErrorCode,
  message: string,
  extra: Partial<Omit<JobServiceError, 'ok' | 'code' | 'message'>> = {},
): JobServiceError {
  return { ok: false, code, message, ...extra };
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function validateJobDefinition(input: NewJobFileInput): JobServiceResult<NormalizedJobDefinition> {
  if (input.type === 'prompt' && !input.prompt) {
    return serviceError('missing_prompt', 'prompt is required for prompt jobs.');
  }
  if (input.type === 'message' && !input.content) {
    return serviceError('missing_content', 'content is required for message jobs.');
  }

  try {
    assertSafeChatId(input.targetChatId);
  } catch (err) {
    return serviceError(
      'invalid_target_chat_id',
      `Invalid target_chat_id: ${errorMessage(err, 'not a chat id')}`,
    );
  }

  if (typeof input.agent !== 'string' || !input.agent || !input.isKnownAgent(input.agent)) {
    // The id is echoed as data: shortened, with control characters escaped.
    return serviceError('unknown_agent', `Unknown agent ${JSON.stringify(String(input.agent ?? '').slice(0, 64))}.`);
  }

  let timezone: string;
  try {
    timezone = normalizeJobTimezone(input.timezone);
  } catch (err) {
    return serviceError('invalid_timezone', `Invalid timezone: ${errorMessage(err, input.timezone ?? '')}`);
  }

  try {
    const expanded = expandSchedule(input.schedule, timezone);
    const tooFrequent = scheduleTooFrequentError(expanded.cron, timezone);
    if (tooFrequent) return tooFrequent;
    const nextRunAt = computeNextRun(expanded.cron, timezone);
    return {
      ok: true,
      id: jobIdForName(input.name),
      cron: expanded.cron,
      scheduleHuman: expanded.human,
      timezone,
      nextRunAt,
    };
  } catch (err) {
    return serviceError(
      'invalid_schedule',
      `Invalid schedule expression: ${errorMessage(err, input.schedule)}`,
    );
  }
}

function buildJobFile(
  input: NewJobFileInput,
  normalized: NormalizedJobDefinition,
): Job {
  return {
    meta: {
      id: normalized.id,
      revision: 1,
      name: input.name,
      type: input.type,
      schedule: normalized.cron,
      schedule_human: normalized.scheduleHuman,
      timezone: normalized.timezone,
      ...(input.type === 'prompt' ? { prompt: input.prompt } : { content: input.content, msg_type: 'text' }),
      target_chat_id: input.targetChatId,
      agent: input.agent,
      ...(input.model ? { model: input.model } : {}),
      origin_chat_id: input.originChatId,
      status: input.status ?? 'active',
      created_by: input.caller,
      created_at: new Date().toISOString(),
    },
    runtime: createInitialJobRuntime(normalized.nextRunAt),
  };
}

/**
 * Added for lark-connector: a schedule may not run more often than LARK_CRON_MIN_INTERVAL_MINUTES. Anyone
 * who may talk to the bot can create jobs, and every run of one is an agent turn as the machine's user.
 */
function scheduleTooFrequentError(cron: string, timezone: string): JobServiceError | null {
  const floorMinutes = appConfig.cronMinIntervalMinutes;
  const gapMinutes = shortestScheduleGapMs(cron, timezone) / 60_000;
  if (gapMinutes >= floorMinutes) return null;
  return serviceError(
    'schedule_too_frequent',
    `This schedule would run ${gapMinutes <= 1 ? 'every minute' : `${gapMinutes} minutes apart`}; the shortest interval allowed is ${floorMinutes} minutes (LARK_CRON_MIN_INTERVAL_MINUTES, set by the operator).`,
  );
}

/** One creator may hold at most LARK_CRON_MAX_JOBS_PER_USER jobs, active or paused. */
async function jobLimitError(caller: string): Promise<JobServiceError | null> {
  const limit = appConfig.cronMaxJobsPerUser;
  const owned = (await listAllJobs()).filter((job) => job.meta.created_by === caller).length;
  if (owned < limit) return null;
  return serviceError(
    'job_limit_reached',
    `You already have ${owned} scheduled jobs; the limit is ${limit} per user. Delete one before creating another.`,
  );
}

let creationQueue: Promise<unknown> = Promise.resolve();

/**
 * Creations run one at a time in this process. "Is the id free" and "is the
 * creator under the limit" are answered and the file written without another
 * creation in between, so two requests arriving together cannot both take one
 * id (the second would replace the first, possibly someone else's job) or
 * pass the limit together.
 */
function serializeCreation<T>(fn: () => Promise<T>): Promise<T> {
  const run = creationQueue.then(fn, fn);
  creationQueue = run.catch(() => undefined);
  return run;
}

async function writeNewJob(
  input: NewJobFileInput,
  normalized: NormalizedJobDefinition,
): Promise<JobServiceResult<{ job: Job }>> {
  return serializeCreation(async () => {
    if (await jobExists(normalized.id)) {
      return serviceError('job_exists', `Job "${normalized.id}" already exists.`, { jobId: normalized.id });
    }

    const limitError = await jobLimitError(input.caller);
    if (limitError) return limitError;
    const job = buildJobFile(input, normalized);
    await writeJob(job);
    return { ok: true, job };
  });
}

export async function createJob(input: CreateJobInput): Promise<JobServiceResult<{
  job: Job;
  scheduleHuman: string;
  timezone: string;
  nextRunAt: string;
}>> {
  const normalized = validateJobDefinition(input);
  if (!normalized.ok) return normalized;

  const written = await writeNewJob(input, normalized);
  if (!written.ok) return written;
  return {
    ok: true,
    job: written.job,
    scheduleHuman: normalized.scheduleHuman,
    timezone: normalized.timezone,
    nextRunAt: normalized.nextRunAt,
  };
}

/**
 * The jobs the caller may see from this chat. The returned jobs are complete,
 * prompts included: a caller that shows more than a summary must check
 * canReadJobBody per job (or use getVisibleJob).
 */
export async function listVisibleJobs(input: ListVisibleJobsInput): Promise<JobServiceResult<{ jobs: Job[] }>> {
  const status = input.status ?? 'all';
  const jobs = await listAllJobs();
  const byStatus = status === 'all' ? jobs : jobs.filter((job) => job.meta.status === status);
  const visible = byStatus.filter((job) => jobVisibleToCaller(job, input));

  return { ok: true, jobs: visible };
}

export function jobVisibleToCaller(
  job: Job,
  scope: Pick<ListVisibleJobsInput, 'caller' | 'chatId' | 'isPrivateChat'>,
): boolean {
  if (scope.isPrivateChat) return job.meta.created_by === scope.caller;
  return job.meta.target_chat_id === scope.chatId;
}

export function canReadJobBody(job: Job, caller: string): boolean {
  return job.meta.created_by === caller || job.meta.type === 'message';
}

/**
 * One job, if the caller may see it from this chat. When the caller may not
 * read the body (someone else's prompt job), `bodyReadable` is false and the
 * returned copy carries no prompt.
 */
export async function getVisibleJob(input: GetVisibleJobInput): Promise<JobServiceResult<{
  job: Job;
  bodyReadable: boolean;
}>> {
  const resolved = await resolveJobReference(input.reference);
  if (!resolved.ok) return resolved;
  if (!jobVisibleToCaller(resolved.job, input)) {
    return serviceError('job_not_visible', 'The job is not visible in this chat.', { jobId: resolved.job.meta.id });
  }
  if (canReadJobBody(resolved.job, input.caller)) {
    return { ok: true, job: resolved.job, bodyReadable: true };
  }
  const { prompt: _prompt, ...meta } = resolved.job.meta;
  return { ok: true, job: { meta, runtime: resolved.job.runtime }, bodyReadable: false };
}

export function formatJobNextRun(job: Job, timezone = jobTimezone(job.meta)): string {
  if (job.meta.status !== 'active') return `- (${job.meta.status})`;
  return formatCronDateTime(job.runtime.next_run_at, timezone);
}

export async function resolveJobReference(reference: JobReference): Promise<JobServiceResult<{ job: Job }>> {
  if (reference.jobId) {
    const job = await readJob(reference.jobId);
    return job
      ? { ok: true, job }
      : serviceError('job_not_found', `Job "${reference.jobId}" not found.`, { jobId: reference.jobId });
  }

  if (!reference.name) {
    return serviceError('job_not_found', 'Job reference requires job_id or name.');
  }

  const jobs = await listAllJobs();
  const byName = jobs.filter((job) => job.meta.name === reference.name);
  if (byName.length === 1) return { ok: true, job: byName[0] };
  if (byName.length > 1) {
    return serviceError(
      'ambiguous_reference',
      `Multiple jobs are named "${reference.name}". Use the stable job_id instead.`,
    );
  }

  // A name matches only exactly. Guessing by "the id this name would give" once let a new name replace
  // a different job whose readable id happened to be the same.
  return serviceError('job_not_found', `Job "${reference.name}" not found.`);
}

function ownerMismatchError(
  job: Job,
  caller: string,
): JobServiceError | null {
  if (job.meta.created_by === caller) return null;
  return serviceError(
    'owner_mismatch',
    `You are not the owner of "${job.meta.id}". Only ${job.meta.created_by} can modify it.`,
    { jobId: job.meta.id, owner: job.meta.created_by },
  );
}

function normalizeUpdateSchedule(
  job: Job,
  updates: UpdateJobInput['updates'],
): JobServiceResult<{
  requestedTimezone: string | null;
  expandedSchedule: { cron: string; human: string } | null;
}> {
  let requestedTimezone: string | null = null;
  if (updates.timezone !== undefined) {
    try {
      requestedTimezone = normalizeJobTimezone(updates.timezone);
    } catch (err) {
      return serviceError('invalid_timezone', `Invalid timezone: ${errorMessage(err, updates.timezone)}`);
    }
  }

  if (updates.schedule === undefined) {
    return { ok: true, requestedTimezone, expandedSchedule: null };
  }

  try {
    const timezone = requestedTimezone ?? jobTimezone(job.meta);
    const expandedSchedule = expandSchedule(updates.schedule, timezone);
    const tooFrequent = scheduleTooFrequentError(expandedSchedule.cron, timezone);
    if (tooFrequent) return tooFrequent;
    return { ok: true, requestedTimezone, expandedSchedule };
  } catch (err) {
    return serviceError('invalid_schedule', `Invalid schedule: ${errorMessage(err, updates.schedule)}`);
  }
}

export async function updateJob(input: UpdateJobInput): Promise<JobServiceResult<{ job: Job }>> {
  const resolved = await resolveJobReference(input.reference);
  if (!resolved.ok) return resolved;

  if (
    input.expectedCreatedAt !== undefined
    && resolved.job.meta.created_at !== input.expectedCreatedAt
  ) {
    return serviceError(
      'stale_job',
      `Job "${resolved.job.meta.id}" was replaced after this action was created.`,
      { jobId: resolved.job.meta.id },
    );
  }

  const ownerError = ownerMismatchError(resolved.job, input.caller);
  if (ownerError) return ownerError;

  const scheduleUpdate = normalizeUpdateSchedule(resolved.job, input.updates);
  if (!scheduleUpdate.ok) return scheduleUpdate;
  const { requestedTimezone, expandedSchedule } = scheduleUpdate;

  let ownerMismatch: string | null = null;
  let staleInstance = false;
  const updated = await mutateJob(resolved.job.meta.id, (latest) => {
    if (
      input.expectedCreatedAt !== undefined
      && latest.meta.created_at !== input.expectedCreatedAt
    ) {
      staleInstance = true;
      return false;
    }
    if (latest.meta.created_by !== input.caller) {
      ownerMismatch = latest.meta.created_by;
      return false;
    }

    if (input.updates.name !== undefined) latest.meta.name = input.updates.name;
    if (input.updates.prompt !== undefined) latest.meta.prompt = input.updates.prompt;
    if (input.updates.content !== undefined) latest.meta.content = input.updates.content;
    if (input.updates.model !== undefined) latest.meta.model = input.updates.model || undefined;
    if (requestedTimezone) latest.meta.timezone = requestedTimezone;
    if (expandedSchedule) {
      latest.meta.schedule = expandedSchedule.cron;
      latest.meta.schedule_human = expandedSchedule.human;
      latest.runtime.next_run_at = computeNextRun(expandedSchedule.cron, jobTimezone(latest.meta));
    }
    if (requestedTimezone && !expandedSchedule) {
      latest.runtime.next_run_at = computeNextRun(latest.meta.schedule, requestedTimezone);
    }
    if (input.updates.status !== undefined) {
      latest.meta.status = input.updates.status;
      if (input.updates.status === 'active' && !expandedSchedule && !requestedTimezone) {
        latest.runtime.next_run_at = computeNextRun(latest.meta.schedule, jobTimezone(latest.meta));
      }
    }
  });

  if (staleInstance) {
    return serviceError(
      'stale_job',
      `Job "${resolved.job.meta.id}" was replaced after this action was created.`,
      { jobId: resolved.job.meta.id },
    );
  }

  if (ownerMismatch) {
    return serviceError(
      'owner_mismatch',
      `You are not the owner of "${resolved.job.meta.id}". Only ${ownerMismatch} can modify it.`,
      { jobId: resolved.job.meta.id, owner: ownerMismatch },
    );
  }
  if (!updated) {
    return serviceError('job_not_found', `Job "${resolved.job.meta.id}" not found.`, {
      jobId: resolved.job.meta.id,
    });
  }

  return { ok: true, job: updated };
}

export async function deleteJob(input: DeleteJobInput): Promise<JobServiceResult<{ jobId: string }>> {
  const resolved = await resolveJobReference(input.reference);
  if (!resolved.ok) return resolved;

  const ownerError = ownerMismatchError(resolved.job, input.caller);
  if (ownerError) return ownerError;

  const deleted = await deleteJobFile(resolved.job.meta.id);
  if (!deleted) {
    return serviceError('job_not_found', `Job "${resolved.job.meta.id}" not found.`, {
      jobId: resolved.job.meta.id,
    });
  }

  return { ok: true, jobId: resolved.job.meta.id };
}

export async function upsertJob(input: UpsertJobInput): Promise<JobServiceResult<{
  job: Job;
  created: boolean;
  scheduleHuman: string;
  timezone: string;
  nextRunAt: string;
}>> {
  const normalized = validateJobDefinition(input);
  if (!normalized.ok) return normalized;

  const existing = await resolveJobReference({ name: input.name });
  if (existing.ok) {
    const ownerError = ownerMismatchError(existing.job, input.caller);
    if (ownerError) return ownerError;

    let ownerMismatch: string | null = null;
    const updated = await mutateJob(existing.job.meta.id, (latest) => {
      if (latest.meta.created_by !== input.caller) {
        ownerMismatch = latest.meta.created_by;
        return false;
      }
      latest.meta.name = input.name;
      latest.meta.type = input.type;
      latest.meta.schedule = normalized.cron;
      latest.meta.schedule_human = normalized.scheduleHuman;
      latest.meta.timezone = normalized.timezone;
      latest.meta.target_chat_id = input.targetChatId;
      latest.meta.agent = input.agent;
      latest.meta.model = input.model || undefined;
      latest.meta.status = input.status ?? 'active';
      if (input.type === 'prompt') {
        latest.meta.prompt = input.prompt;
        delete latest.meta.content;
        delete latest.meta.msg_type;
      } else {
        latest.meta.content = input.content;
        latest.meta.msg_type = 'text';
        delete latest.meta.prompt;
      }
      latest.runtime.next_run_at = computeNextRun(normalized.cron, normalized.timezone);
      latest.runtime.last_error = null;
    });

    if (ownerMismatch) {
      return serviceError(
        'owner_mismatch',
        `You are not the owner of "${existing.job.meta.id}". Only ${ownerMismatch} can modify it.`,
        { jobId: existing.job.meta.id, owner: ownerMismatch },
      );
    }
    if (!updated) {
      return serviceError('job_not_found', `Job "${existing.job.meta.id}" not found.`, {
        jobId: existing.job.meta.id,
      });
    }

    return {
      ok: true,
      job: updated,
      created: false,
      scheduleHuman: normalized.scheduleHuman,
      timezone: normalized.timezone,
      nextRunAt: updated.runtime.next_run_at,
    };
  }

  if (existing.code !== 'job_not_found') return existing;

  const written = await writeNewJob(input, normalized);
  if (!written.ok) return written;
  return {
    ok: true,
    job: written.job,
    created: true,
    scheduleHuman: normalized.scheduleHuman,
    timezone: normalized.timezone,
    nextRunAt: normalized.nextRunAt,
  };
}
