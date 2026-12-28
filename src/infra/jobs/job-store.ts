// Ported from codex-lark-plugin v2.22.0: src/job-store.ts
/**
 * Job Store — CRUD operations for cronjob JSON files.
 *
 * Each job is stored as a separate JSON file at {jobsDir}/{id}.json.
 * The file contains a { meta, runtime } structure separating user-defined
 * configuration from system-managed execution state.
 */
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CronExpressionParser } from 'cron-parser';
import { appConfig } from '../../config.js';
import type { Job, JobMeta, JobRuntime } from './job-contracts.js';
import { jobTimezone, normalizeJobTimezone } from './job-timezone.js';
export type { Job, JobFile, JobMeta, JobRuntime } from './job-contracts.js';
export { jobTimezone, normalizeJobTimezone } from './job-timezone.js';

// ─── Types ──────────────────────────────────────────────────

export function createInitialJobRuntime(nextRunAt: string): JobRuntime {
  return {
    last_run_at: null,
    next_run_at: nextRunAt,
    run_count: 0,
    last_error: null,
    run_id: null,
    run_status: null,
    output_status: null,
    delivery_status: null,
    report: null,
    report_type: null,
    report_ran_by: null,
    report_context: null,
    delivery_error: null,
    diagnostics: null,
  };
}

// ─── Logging ────────────────────────────────────────────────

export type JobStoreLogger = (line: string) => void;

const defaultLogger: JobStoreLogger = (line) => console.error(line);
let logLine: JobStoreLogger = defaultLogger;

/**
 * Where the store reports files it skipped or repaired. Lines name the file and
 * the kind of problem, never the file's content. `null` restores the default (stderr).
 */
export function setJobStoreLogger(logger: JobStoreLogger | null): void {
  logLine = logger ?? defaultLogger;
}

// ─── ID Sanitization ────────────────────────────────────────

export function sanitizeJobId(input: string): string {
  const id = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return id || `job-${Date.now()}`;
}

/**
 * The id a job gets from its name. A plain ASCII name keeps a readable id. A name with other characters
 * (which the readable part cannot tell apart: "团队A日报" and "团队A周报" would both be "a") also carries
 * a digest of the whole name, so different names never share an id and the same name always gets the same one.
 */
export function jobIdForName(name: string): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (slug && !/[^\x00-\x7f]/.test(name)) return slug.slice(0, 40).replace(/-+$/, '');
  const digest = createHash('sha256').update(name.normalize('NFC')).digest('hex').slice(0, 10);
  return `${(slug || 'job').slice(0, 30).replace(/-+$/, '')}-${digest}`;
}

const JOB_ID_PATTERN = /^[a-z0-9-]{1,64}$/;

/**
 * Whether `id` may name a job file. Every id produced by sanitizeJobId passes;
 * anything else (path separators, dots, control characters, upper case, over 64
 * characters) is refused before it is joined into a path.
 */
export function isValidJobId(id: unknown): id is string {
  return typeof id === 'string' && JOB_ID_PATTERN.test(id);
}

// ─── Schedule Alias Expansion ───────────────────────────────

const DAY_MAP: Record<string, string> = {
  sun: '0', mon: '1', tue: '2', wed: '3', thu: '4', fri: '5', sat: '6',
  sunday: '0', monday: '1', tuesday: '2', wednesday: '3',
  thursday: '4', friday: '5', saturday: '6',
};

export const SUPPORTED_SCHEDULE_FORMAT_HINT =
  'Use a supported recurring format such as "daily at 09:00", "weekdays at 09:00", ' +
  '"weekly on mon at 09:00", "every 5m", "every 2h", or a 5-field cron expression like "0 9 * * *".';

function assertNotUnsupportedOneOffSchedule(trimmed: string): void {
  const oneOffAlias = /^(once|now|later)$/i;
  const relativeOneOff = /^(today|tomorrow)\s+at\s+\d{1,2}:\d{2}$/i;
  const absoluteTimestamp = /^\d{4}-\d{2}-\d{2}[ T]\d{1,2}:\d{2}$/i;
  if (oneOffAlias.test(trimmed) || relativeOneOff.test(trimmed) || absoluteTimestamp.test(trimmed)) {
    throw new Error(`unsupported schedule "${trimmed}": one-off schedules are not supported yet. ${SUPPORTED_SCHEDULE_FORMAT_HINT}`);
  }
}

/**
 * Expand a human-friendly schedule alias to a standard 5-field cron expression.
 * If the input is already a valid cron expression, returns it as-is.
 * Returns { cron, human } where human is the display label.
 */
export function expandSchedule(input: string, timezone = appConfig.cronTimezone): { cron: string; human: string } {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) {
    throw new Error('schedule is required');
  }
  assertNotUnsupportedOneOffSchedule(trimmed);
  let result: { cron: string; human: string } | null = null;

  // every Nm
  let match = trimmed.match(/^every\s+(\d+)\s*m(?:in(?:ute)?s?)?$/);
  if (match) {
    const n = Number(match[1]);
    if (!Number.isInteger(n) || n < 1 || n > 60) {
      throw new Error('every Nm must be between 1m and 60m');
    }
    if (60 % n !== 0) {
      throw new Error('every Nm must divide evenly into 60 minutes');
    }
    result = { cron: `*/${n} * * * *`, human: `every ${n}m` };
  }

  // every Nh
  if (!result) {
    match = trimmed.match(/^every\s+(\d+)\s*h(?:ours?)?$/);
    if (match) {
      const n = Number(match[1]);
      if (!Number.isInteger(n) || n < 1 || n > 24) {
        throw new Error('every Nh must be between 1h and 24h');
      }
      if (24 % n !== 0) {
        throw new Error('every Nh must divide evenly into 24 hours');
      }
      result = { cron: `0 */${n} * * *`, human: `every ${n}h` };
    }
  }

  // daily at HH:MM
  if (!result) {
    match = trimmed.match(/^daily\s+at\s+(\d{1,2}):(\d{2})$/);
    if (match) {
      const [, h, m] = match;
      result = { cron: `${parseInt(m)} ${parseInt(h)} * * *`, human: `daily at ${h}:${m}` };
    }
  }

  // weekdays at HH:MM
  if (!result) {
    match = trimmed.match(/^weekdays\s+at\s+(\d{1,2}):(\d{2})$/);
    if (match) {
      const [, h, m] = match;
      result = { cron: `${parseInt(m)} ${parseInt(h)} * * 1-5`, human: `weekdays at ${h}:${m}` };
    }
  }

  // weekly on {day} at HH:MM
  if (!result) {
    match = trimmed.match(/^weekly\s+on\s+(\w+)\s+at\s+(\d{1,2}):(\d{2})$/);
    if (match) {
      const [, day, h, m] = match;
      const dayNum = DAY_MAP[day];
      if (dayNum !== undefined) {
        result = { cron: `${parseInt(m)} ${parseInt(h)} * * ${dayNum}`, human: `weekly on ${day} at ${h}:${m}` };
      }
    }
  }

  // Fallback: treat input as a raw cron expression
  if (!result) {
    result = { cron: trimmed, human: trimmed };
  }

  // Parse the final cron against the configured timezone to validate syntax.
  // Bad cron syntax throws immediately; invalid LARK_CRON_TIMEZONE values
  // only fail later when computeNextRun() calls .next() on the expression,
  // but create_job always calls computeNextRun after expandSchedule, so both
  // classes of error surface at create_job time (not at scheduler-tick time).
  CronExpressionParser.parse(result.cron, { tz: normalizeJobTimezone(timezone) });

  return result;
}

/**
 * Compute the next run time from a cron expression.
 * Uses the supplied IANA timezone, defaulting to LARK_CRON_TIMEZONE.
 * Job callers should pass meta.timezone so cron hours match that job's
 * persisted wall-clock semantics.
 */
export function computeNextRun(
  cronExpr: string,
  timezone = appConfig.cronTimezone,
  currentDate?: Date,
): string {
  const expr = CronExpressionParser.parse(cronExpr, {
    tz: normalizeJobTimezone(timezone),
    ...(currentDate ? { currentDate } : {}),
  });
  return expr.next().toISOString()!;
}

/**
 * Added for lark-connector: the shortest time between two runs of a schedule, in milliseconds, among its
 * runs of the coming eight days (at most 600 of them, which is two days of a run every five minutes). A
 * schedule can be dense in one part of the hour, the day or the week only, so the first few runs do not tell.
 */
export function shortestScheduleGapMs(cronExpr: string, timezone = appConfig.cronTimezone, from?: Date): number {
  const expr = CronExpressionParser.parse(cronExpr, { tz: normalizeJobTimezone(timezone), ...(from ? { currentDate: from } : {}) });
  let previous = expr.next().getTime();
  const until = previous + 8 * 24 * 3_600_000;
  let shortest = Infinity;
  for (let i = 1; i < 600; i++) {
    const next = expr.next().getTime();
    shortest = Math.min(shortest, next - previous);
    if (next > until) break;
    previous = next;
  }
  return shortest;
}

/**
 * Compute the latest scheduled occurrence at or before `now`.
 *
 * Used by crash recovery for jobs that may have missed many intervals while
 * the daemon was offline. Adding 1ms makes exact-boundary timestamps inclusive
 * because cron-parser's `prev()` is exclusive of `currentDate`.
 */
export function computeLatestDueRun(
  cronExpr: string,
  now: Date = new Date(),
  timezone = appConfig.cronTimezone,
): string {
  const inclusiveNow = new Date(now.getTime() + 1);
  const expr = CronExpressionParser.parse(cronExpr, {
    tz: normalizeJobTimezone(timezone),
    currentDate: inclusiveNow,
  });
  return expr.prev().toISOString()!;
}

export function formatCronDateTime(
  isoTimestamp: string | null | undefined,
  timezone = appConfig.cronTimezone,
  empty = 'never',
): string {
  if (!isoTimestamp) return empty;
  const date = new Date(isoTimestamp);
  if (!Number.isFinite(date.getTime())) return isoTimestamp;
  const tz = normalizeJobTimezone(timezone);

  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const byType = new Map(parts.map((part) => [part.type, part.value]));
    const wallTime = [
      `${byType.get('year')}-${byType.get('month')}-${byType.get('day')}`,
      `${byType.get('hour')}:${byType.get('minute')}:${byType.get('second')}`,
    ].join(' ');
    return `${wallTime} (${tz}; UTC ${date.toISOString()})`;
  } catch {
    return `${date.toISOString()} (tz=${tz})`;
  }
}

// ─── CRUD ───────────────────────────────────────────────────

async function ensureJobsDir(): Promise<string> {
  const dir = appConfig.jobsDir;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The only place a job id becomes a path. Refuses ids that could name anything but `<jobsDir>/<id>.json`. */
function jobPath(id: string): string {
  if (!isValidJobId(id)) throw new Error('invalid job id');
  return path.join(appConfig.jobsDir, `${id}.json`);
}

function canonicalJobIdFromFile(file: string): string {
  return path.basename(file, '.json');
}

const jobWriteQueues = new Map<string, Promise<void>>();

async function withJobWriteQueue<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const previous = jobWriteQueues.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => gate);
  jobWriteQueues.set(id, queued);

  await previous.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (jobWriteQueues.get(id) === queued) {
      jobWriteQueues.delete(id);
    }
  }
}

function applyCanonicalJobId(job: Job, id: string, source: string): Job {
  if (job.meta.id && job.meta.id !== id) {
    logLine(
      `[job-store] Using filename id "${id}" for ${source}; file meta.id=${JSON.stringify(String(job.meta.id).slice(0, 80))} is stale.`,
    );
  }
  job.meta.id = id;
  return job;
}

/**
 * Backfill new fields on pre-v0.9 jobs so the rest of the code can rely on them.
 * Exported for unit testing; production callers should use readJob / listAllJobs.
 *
 * Handles in-field transitions from earlier releases:
 *   - Pre-v0.9 jobs lack origin_chat_id. Backfill from target_chat_id.
 *   - Pre-v0.9 jobs often have empty created_by. Attribute to LARK_OWNER_OPEN_ID
 *     so the operator retains update/delete rights after upgrade.
 *   - Jobs written before the `agent` field existed run on the default agent.
 *
 * v0.9.0 also introduced a short-lived `send_chat_id` field (identical to
 * target_chat_id). v0.11.1 drops it — any job file still carrying the key
 * is handled by a cast-aware read below, then forgotten on next write.
 */
export function backfillJob(job: Job): Job {
  // Resurrect target_chat_id from the dropped v0.9-v0.11.0 send_chat_id field
  // if a job file was written by one of those releases and target_chat_id is
  // somehow missing. Then drop the legacy field so it doesn't get persisted
  // back on the next write — prevents permanent ghost-field pollution of
  // operators' job JSON files.
  const legacy = job.meta as unknown as { send_chat_id?: string };
  if (!job.meta.target_chat_id && legacy.send_chat_id) {
    job.meta.target_chat_id = legacy.send_chat_id;
  }
  if (legacy.send_chat_id !== undefined) {
    delete legacy.send_chat_id;
  }

  if (!job.meta.origin_chat_id) job.meta.origin_chat_id = job.meta.target_chat_id;
  if (!Number.isSafeInteger(job.meta.revision) || job.meta.revision < 1) job.meta.revision = 1;
  if (!job.meta.timezone) job.meta.timezone = appConfig.cronTimezone;
  if (typeof job.meta.agent !== 'string' || !job.meta.agent.trim()) job.meta.agent = appConfig.defaultAgent;
  job.runtime = {
    ...createInitialJobRuntime(job.runtime.next_run_at),
    ...job.runtime,
    run_id: job.runtime.run_id ?? null,
    run_status: job.runtime.run_status ?? null,
    output_status: job.runtime.output_status ?? null,
    delivery_status: job.runtime.delivery_status ?? null,
    report: job.runtime.report ?? null,
    report_type: job.runtime.report_type ?? null,
    report_ran_by: job.runtime.report_ran_by ?? null,
    report_context: job.runtime.report_context ?? null,
    delivery_error: job.runtime.delivery_error ?? null,
    diagnostics: job.runtime.diagnostics ?? null,
  };

  // Legacy jobs may have empty created_by (the old create_job defaulted to '').
  // Without a valid owner, update_job / delete_job would permanently reject
  // every caller. Attribute to the operator via LARK_OWNER_OPEN_ID so the
  // person running the upgrade can still manage them. If LARK_OWNER_OPEN_ID
  // is unset, we leave the field empty — operator can set it and restart.
  if (!job.meta.created_by && appConfig.ownerOpenId) {
    job.meta.created_by = appConfig.ownerOpenId;
  }
  return job;
}

/** Valid JSON that is not a usable job. The message names the problem, never the content. */
class JobFileShapeError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Turn the text of a job file into a job the rest of the code can rely on:
 * `{ meta, runtime }` objects, older fields backfilled, the id taken from the
 * file name, and the fields a scheduler needs present and well-typed.
 */
function parseJobFile(data: string, id: string, source: string): Job {
  const parsed: unknown = JSON.parse(data);
  if (!isRecord(parsed) || !isRecord(parsed.meta) || !isRecord(parsed.runtime)) {
    throw new JobFileShapeError('expected an object with "meta" and "runtime"');
  }
  const job = applyCanonicalJobId(backfillJob(parsed as unknown as Job), id, source);
  const { meta, runtime } = job;
  const problem =
    typeof meta.name !== 'string' ? 'meta.name is not a string'
      : meta.type !== 'prompt' && meta.type !== 'message' ? 'meta.type is not "prompt" or "message"'
        : typeof meta.schedule !== 'string' || !meta.schedule ? 'meta.schedule is missing'
          : typeof meta.target_chat_id !== 'string' ? 'meta.target_chat_id is not a string'
            : meta.status !== 'active' && meta.status !== 'paused' ? 'meta.status is not "active" or "paused"'
              : typeof meta.created_by !== 'string' ? 'meta.created_by is not a string'
                : typeof runtime.next_run_at !== 'string' || !Number.isFinite(Date.parse(runtime.next_run_at))
                  ? 'runtime.next_run_at is not a timestamp'
                  : null;
  if (problem) throw new JobFileShapeError(problem);
  return job;
}

export async function readJob(id: string): Promise<Job | null> {
  return readJobUnlocked(id);
}

async function readJobUnlocked(id: string): Promise<Job | null> {
  try {
    const data = await fs.readFile(jobPath(id), 'utf-8');
    return parseJobFile(data, id, `${id}.json`);
  } catch {
    return null;
  }
}

/**
 * Persist a job to disk under `{jobsDir}/{job.meta.id}.json`.
 *
 * The filename is the canonical job id when reading. writeJob is still a
 * full-file overwrite for new jobs or deliberate whole-job rewrites; callers
 * that update an existing job should prefer mutateJob so concurrent runtime
 * writes do not clobber user-edited metadata.
 */
export async function writeJob(job: Job): Promise<void> {
  jobPath(job.meta.id);
  await withJobWriteQueue(job.meta.id, () => writeJobUnlocked(job));
}

/**
 * Whole-file replace through a temporary file in the same directory: the new
 * content is flushed to disk, then renamed over the old file, so a reader or a
 * crash sees either the old job or the new one, never a partial file. The
 * temporary name does not end in `.json`, so listAllJobs never picks it up.
 */
async function writeJobUnlocked(job: Job): Promise<void> {
  const target = jobPath(job.meta.id);
  const dir = await ensureJobsDir();
  if (!Number.isSafeInteger(job.meta.revision) || job.meta.revision < 1) job.meta.revision = 1;
  const body = JSON.stringify(job, null, 2);
  const tmpPath = path.join(dir, `.${job.meta.id}.json.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const handle = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await handle.writeFile(body, 'utf-8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.rename(tmpPath, target);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function mutateJob(
  id: string,
  mutate: (job: Job) => void | false | Promise<void | false>,
): Promise<Job | null> {
  if (!isValidJobId(id)) return null;
  return withJobWriteQueue(id, async () => {
    const job = await readJobUnlocked(id);
    if (!job) return null;
    const definitionBefore = jobDefinitionSnapshot(job.meta);
    const revisionBefore = job.meta.revision;
    const shouldContinue = await mutate(job);
    if (shouldContinue === false) return job;
    // The file name is the id; a mutator cannot move the job to another file.
    job.meta.id = id;
    if (jobDefinitionSnapshot(job.meta) !== definitionBefore) {
      job.meta.revision = revisionBefore + 1;
    } else {
      job.meta.revision = revisionBefore;
    }
    await writeJobUnlocked(job);
    return job;
  });
}

function jobDefinitionSnapshot(meta: JobMeta): string {
  return JSON.stringify({
    name: meta.name,
    type: meta.type,
    schedule: meta.schedule,
    scheduleHuman: meta.schedule_human,
    timezone: meta.timezone ?? null,
    prompt: meta.prompt ?? null,
    content: meta.content ?? null,
    messageType: meta.msg_type ?? null,
    targetChatId: meta.target_chat_id,
    originChatId: meta.origin_chat_id,
    agent: meta.agent,
    model: meta.model ?? null,
    status: meta.status,
  });
}

export async function deleteJob(id: string): Promise<boolean> {
  if (!isValidJobId(id)) return false;
  return withJobWriteQueue(id, async () => {
    try {
      await fs.unlink(jobPath(id));
      return true;
    } catch {
      return false;
    }
  });
}

export async function listAllJobs(): Promise<Job[]> {
  const dir = appConfig.jobsDir;
  let files: string[];
  try {
    files = await fs.readdir(dir);
  } catch {
    return [];
  }
  const jsonFiles = files.filter(f => f.endsWith('.json'));

  // Read all files in parallel — was sequential awaits in v1.0.6 and
  // earlier, which made list_jobs / scheduler tick O(N × per-file latency).
  // Negligible at typical scale (<10 jobs) but linear-bad once cronjob
  // counts grow. Promise.all with Promise.allSettled-style per-file
  // error handling preserves the "one bad file doesn't break the rest"
  // semantics of the original loop. See #64.
  const results = await Promise.all(
    jsonFiles.map(async (file): Promise<Job | null> => {
      const id = canonicalJobIdFromFile(file);
      // A file readJob / mutateJob could never address is not a job.
      if (!isValidJobId(id)) {
        logLine(`[job-store] Skipping ${JSON.stringify(file.slice(0, 120))}: the file name is not a valid job id.`);
        return null;
      }
      try {
        const data = await fs.readFile(path.join(dir, file), 'utf-8');
        return parseJobFile(data, id, file);
      } catch (err: any) {
        // Distinguish three failure modes so the operator's log signal
        // matches the actual cause (#64):
        //   - ENOENT: file vanished between readdir and readFile (benign
        //     race with concurrent deleteJob). Silent skip — the file is
        //     legitimately gone, which is the desired state.
        //   - SyntaxError / wrong shape: genuinely corrupt.
        //   - Other (EACCES, EISDIR, etc.): unreadable for an unexpected
        //     reason. Operator should investigate.
        // A JSON syntax error message quotes the text around the error, which
        // may be part of a prompt, so only the kind of problem is reported.
        if (err?.code === 'ENOENT') return null;
        if (err instanceof SyntaxError) {
          logLine(`[job-store] Skipping corrupt job file ${file} (invalid JSON).`);
        } else if (err instanceof JobFileShapeError) {
          logLine(`[job-store] Skipping corrupt job file ${file} (${err.message}).`);
        } else {
          logLine(`[job-store] Skipping unreadable job file ${file} (${String(err?.code ?? err?.name ?? 'error')}).`);
        }
        return null;
      }
    }),
  );

  return results.filter((j): j is Job => j !== null);
}

export async function jobExists(id: string): Promise<boolean> {
  try {
    await fs.access(jobPath(id));
    return true;
  } catch {
    return false;
  }
}
