// Storage and schedule cases ported from codex-lark-plugin v2.22.0: scripts/job-smoke.ts, plus the cases of plan 3 task 1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { appConfig } from '../../src/config.js';
import {
  SUPPORTED_SCHEDULE_FORMAT_HINT,
  backfillJob,
  computeLatestDueRun,
  computeNextRun,
  createInitialJobRuntime,
  deleteJob,
  expandSchedule,
  formatCronDateTime,
  isValidJobId,
  jobExists,
  jobTimezone,
  listAllJobs,
  mutateJob,
  normalizeJobTimezone,
  readJob,
  sanitizeJobId,
  setJobStoreLogger,
  writeJob,
  type Job,
  type JobFile,
} from '../../src/infra/jobs/job-store.js';

const tmpDirs: string[] = [];
const savedConfig = { jobsDir: appConfig.jobsDir, cronTimezone: appConfig.cronTimezone, ownerOpenId: appConfig.ownerOpenId, defaultAgent: appConfig.defaultAgent };
const config = appConfig as unknown as Record<string, unknown>;

/** Points the store at a fresh directory; restored after the test. */
function useJobsDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `job-store-${name}-`));
  tmpDirs.push(dir);
  config.jobsDir = dir;
  return dir;
}

/** Collects what the store reports through its logger. */
function captureLog(): string[] {
  const lines: string[] = [];
  setJobStoreLogger((line) => { lines.push(line); });
  return lines;
}

afterEach(() => {
  Object.assign(config, savedConfig);
  setJobStoreLogger(null);
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const mode = (p: string): number => fs.statSync(p).mode & 0o777;

function makeJob(id: string, meta: Partial<Job['meta']> = {}): Job {
  return {
    meta: {
      id,
      revision: 1,
      name: `Job ${id}`,
      type: 'message',
      schedule: '* * * * *',
      schedule_human: 'every 1m',
      timezone: 'UTC',
      content: 'hi',
      msg_type: 'text',
      target_chat_id: 'oc_x',
      origin_chat_id: 'oc_x',
      agent: 'agent-one',
      status: 'active',
      created_by: 'ou_x',
      created_at: '2026-01-01T00:00:00Z',
      ...meta,
    },
    runtime: createInitialJobRuntime('2099-01-01T00:00:00Z'),
  };
}

/** A file as an older release would have left it: no revision, timezone, agent, or new runtime fields. */
function makeLegacyJob(overrides: Record<string, unknown> = {}): JobFile {
  return {
    meta: {
      id: 'legacy-1',
      name: 'Legacy Job',
      type: 'prompt',
      schedule: '0 9 * * *',
      schedule_human: 'daily at 09:00',
      target_chat_id: 'oc_legacy_chat',
      origin_chat_id: '',
      status: 'active',
      created_by: '',
      created_at: '2026-01-01T00:00:00Z',
      ...overrides,
    },
    runtime: { last_run_at: null, next_run_at: '2026-12-31T01:00:00Z', run_count: 0, last_error: null },
  } as unknown as JobFile;
}

// ── ids ─────────────────────────────────────────────────────

test('sanitizeJobId: lower-case, hyphen-separated, trimmed', () => {
  assert.equal(sanitizeJobId('Daily PR Summary'), 'daily-pr-summary');
  assert.equal(sanitizeJobId('  hello world  '), 'hello-world');
  assert.equal(sanitizeJobId('My Task #1!'), 'my-task-1');
  assert.equal(sanitizeJobId('a---b___c'), 'a-b-c');
});

test('sanitizeJobId: names with no usable characters fall back to job-<timestamp>', () => {
  assert.match(sanitizeJobId('每日站会'), /^job-\d+$/);
  assert.match(sanitizeJobId(''), /^job-\d+$/);
});

test('job ids come from the name, are at most 40 characters, and cannot leave the jobs directory', async () => {
  assert.equal(sanitizeJobId('a'.repeat(60)).length, 40);
  assert.equal(sanitizeJobId('../../x'), 'x');
  assert.equal(sanitizeJobId('..\\..\\etc/passwd'), 'etc-passwd');
  assert.equal(sanitizeJobId('a\0b'), 'a-b');
  assert.match(sanitizeJobId('!!!/../$$$'), /^job-\d+$/);
  for (const name of ['../../x', 'a\0b', '!!!', '每日站会', 'x'.repeat(200), '.', '..', '/', 'A/B', ' ']) {
    assert.ok(isValidJobId(sanitizeJobId(name)), `id derived from ${JSON.stringify(name)}`);
  }

  for (const bad of ['../x', '../../x', 'a/b', 'a\\b', 'a\0b', '.', '..', '', 'UPPER', 'has space', 'x.json', 'a'.repeat(65)]) {
    assert.equal(isValidJobId(bad), false, JSON.stringify(bad));
  }
  for (const bad of [undefined, null, 7, {}, ['a']]) assert.equal(isValidJobId(bad), false);
  assert.ok(isValidJobId('a'.repeat(64)));
  assert.ok(isValidJobId('daily-pr-summary-2'));

  // A real job file sits one level above the jobs directory; no id may reach it.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-store-escape-'));
  tmpDirs.push(root);
  const jobsDir = path.join(root, 'jobs');
  config.jobsDir = jobsDir;
  fs.mkdirSync(jobsDir);
  const outside = path.join(root, 'x.json');
  const outsideBody = JSON.stringify(makeJob('x'));
  fs.writeFileSync(outside, outsideBody);

  assert.equal(await readJob('../x'), null);
  assert.equal(await jobExists('../x'), false);
  assert.equal(await deleteJob('../x'), false);
  let called = false;
  assert.equal(await mutateJob('../x', () => { called = true; }), null);
  assert.equal(called, false);
  await assert.rejects(writeJob(makeJob('../x')), /invalid job id/);
  await assert.rejects(writeJob(makeJob('../../evil')), /invalid job id/);
  await assert.rejects(writeJob(makeJob('a\0b')), /invalid job id/);
  await assert.rejects(writeJob(makeJob('')), /invalid job id/);

  assert.equal(fs.readFileSync(outside, 'utf8'), outsideBody, 'the file outside is untouched');
  assert.deepEqual(fs.readdirSync(root).sort(), ['jobs', 'x.json']);
  assert.deepEqual(fs.readdirSync(jobsDir), []);
});

// ── schedules ───────────────────────────────────────────────

test('expandSchedule: friendly forms expand to 5-field cron', () => {
  assert.deepEqual(expandSchedule('every 30m'), { cron: '*/30 * * * *', human: 'every 30m' });
  assert.deepEqual(expandSchedule('every 1m'), { cron: '*/1 * * * *', human: 'every 1m' });
  assert.deepEqual(expandSchedule('every 2h'), { cron: '0 */2 * * *', human: 'every 2h' });
  assert.deepEqual(expandSchedule('daily at 09:00'), { cron: '0 9 * * *', human: 'daily at 09:00' });
  assert.equal(expandSchedule('weekdays at 09:00').cron, '0 9 * * 1-5');
  assert.equal(expandSchedule('weekly on mon at 09:00').cron, '0 9 * * 1');
  assert.equal(expandSchedule('weekly on fri at 17:00').cron, '0 17 * * 5');
  assert.equal(expandSchedule('weekly on sun at 08:00').cron, '0 8 * * 0');
  assert.equal(expandSchedule('0 9 * * 1-5').cron, '0 9 * * 1-5');
});

test('expandSchedule: case-insensitive, accepts "minutes" and "hours"', () => {
  assert.equal(expandSchedule('Daily At 09:00').cron, '0 9 * * *');
  assert.equal(expandSchedule('every 5 minutes').cron, '*/5 * * * *');
  assert.equal(expandSchedule('every 3 hours').cron, '0 */3 * * *');
});

test('expandSchedule: rejects text that is not a schedule, and an empty schedule', () => {
  assert.throws(() => expandSchedule('not a cron'));
  assert.throws(() => expandSchedule('   '), /schedule is required/);
  assert.throws(() => expandSchedule('daily at 25:99'));
});

test('expandSchedule: every-N forms must divide the hour or the day evenly', () => {
  assert.throws(() => expandSchedule('every 7m'), /divide evenly into 60/);
  assert.throws(() => expandSchedule('every 5h'), /divide evenly into 24/);
  assert.throws(() => expandSchedule('every 0m'), /between 1m and 60m/);
  assert.throws(() => expandSchedule('every 90m'), /between 1m and 60m/);
  assert.throws(() => expandSchedule('every 48h'), /between 1h and 24h/);
  assert.equal(expandSchedule('every 60m').cron, '*/60 * * * *');
  assert.equal(expandSchedule('every 24h').cron, '0 */24 * * *');
});

test('every documented schedule form parses; one-off forms are rejected with the format hint', () => {
  const documented: Array<[string, string]> = [
    ...[1, 2, 3, 4, 5, 6, 10, 12, 15, 20, 30, 60].map((n): [string, string] => [`every ${n}m`, `*/${n} * * * *`]),
    ...[1, 2, 3, 4, 6, 8, 12, 24].map((n): [string, string] => [`every ${n}h`, `0 */${n} * * *`]),
    ['daily at 09:00', '0 9 * * *'],
    ['daily at 23:59', '59 23 * * *'],
    ['weekdays at 09:00', '0 9 * * 1-5'],
    ['weekly on mon at 09:00', '0 9 * * 1'],
    ['weekly on tue at 09:00', '0 9 * * 2'],
    ['weekly on wed at 09:00', '0 9 * * 3'],
    ['weekly on thu at 09:00', '0 9 * * 4'],
    ['weekly on fri at 09:00', '0 9 * * 5'],
    ['weekly on sat at 09:00', '0 9 * * 6'],
    ['weekly on sun at 09:00', '0 9 * * 0'],
    ['0 9 * * *', '0 9 * * *'],
    ['*/15 8-18 * * 1-5', '*/15 8-18 * * 1-5'],
    ['30 6 1 * *', '30 6 1 * *'],
  ];
  for (const [input, cron] of documented) {
    assert.equal(expandSchedule(input, 'UTC').cron, cron, input);
    assert.ok(Number.isFinite(Date.parse(computeNextRun(cron, 'UTC'))), input);
  }

  for (const oneOff of ['once', 'now', 'later', 'today at 18:30', 'tomorrow at 09:00', '2026-06-26 09:00', '2026-06-26T09:00']) {
    assert.throws(() => expandSchedule(oneOff), (err: Error) => {
      assert.match(err.message, /unsupported schedule/, oneOff);
      assert.ok(err.message.includes(SUPPORTED_SCHEDULE_FORMAT_HINT), oneOff);
      assert.match(err.message, /daily at 09:00/);
      return true;
    });
  }
});

test('expandSchedule validates against the given time zone, so a bad zone fails at definition time', () => {
  assert.throws(() => expandSchedule('daily at 09:00', 'Not/AZone'), /invalid timezone/);
  assert.equal(expandSchedule('daily at 09:00', 'Asia/Tokyo').cron, '0 9 * * *');
});

test('computeNextRun: a valid ISO time in the future; different expressions give different times', () => {
  const next = new Date(computeNextRun('* * * * *'));
  assert.ok(Number.isFinite(next.getTime()));
  assert.ok(next.getTime() > Date.now() - 60_000);
  assert.ok(new Date(computeNextRun('0 0 * * *')).getTime() > Date.now());
  assert.notEqual(computeNextRun('0 0 * * *'), computeNextRun('0 12 * * *'));
});

test('computeNextRun: the hour is wall-clock time in the given zone, defaulting to the configured zone', () => {
  const from = new Date('2026-06-07T00:30:00.000Z');
  assert.equal(computeNextRun('0 9 * * *', 'UTC', from), '2026-06-07T09:00:00.000Z');
  assert.equal(computeNextRun('0 9 * * *', 'Asia/Shanghai', from), '2026-06-07T01:00:00.000Z');
  assert.equal(computeNextRun('0 9 * * *', 'Asia/Tokyo', from), '2026-06-08T00:00:00.000Z');
  assert.equal(computeNextRun('0 9 * * *', 'America/New_York', from), '2026-06-07T13:00:00.000Z');

  config.cronTimezone = 'Asia/Tokyo';
  assert.equal(computeNextRun('0 9 * * *', undefined, from), '2026-06-08T00:00:00.000Z');
  const hour = new Date(computeNextRun('0 9 * * *')).toLocaleString('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'Asia/Tokyo' });
  assert.equal(Number(hour), 9);
});

test('computeNextRun is strictly after the reference time', () => {
  assert.equal(computeNextRun('*/5 * * * *', 'UTC', new Date('2026-06-07T01:15:00.000Z')), '2026-06-07T01:20:00.000Z');
  assert.equal(computeNextRun('*/5 * * * *', 'UTC', new Date('2026-06-07T01:14:59.999Z')), '2026-06-07T01:15:00.000Z');
});

test('computeLatestDueRun returns the latest slot at or before now, in the job timezone', () => {
  // An exact boundary counts as due.
  assert.equal(computeLatestDueRun('*/5 * * * *', new Date('2026-06-07T01:15:00.000Z')), '2026-06-07T01:15:00.000Z');
  assert.equal(computeLatestDueRun('*/5 * * * *', new Date('2026-06-07T01:14:59.999Z')), '2026-06-07T01:10:00.000Z');
  assert.equal(computeLatestDueRun('*/5 * * * *', new Date('2026-06-07T01:19:00.000Z')), '2026-06-07T01:15:00.000Z');

  // 09:00 on the wall clock of each zone, seen from 2026-06-07 10:00 UTC.
  const now = new Date('2026-06-07T10:00:00.000Z');
  assert.equal(computeLatestDueRun('0 9 * * *', now, 'UTC'), '2026-06-07T09:00:00.000Z');
  assert.equal(computeLatestDueRun('0 9 * * *', now, 'Asia/Shanghai'), '2026-06-07T01:00:00.000Z');
  assert.equal(computeLatestDueRun('0 9 * * *', now, 'Asia/Tokyo'), '2026-06-07T00:00:00.000Z');
  // 09:00 in New York has not happened yet on the 7th (it is 06:00 there): the latest slot is the day before.
  assert.equal(computeLatestDueRun('0 9 * * *', now, 'America/New_York'), '2026-06-06T13:00:00.000Z');

  config.cronTimezone = 'Asia/Shanghai';
  assert.equal(computeLatestDueRun('0 9 * * *', now), '2026-06-07T01:00:00.000Z');
  assert.throws(() => computeLatestDueRun('0 9 * * *', now, 'Not/AZone'), /invalid timezone/);

  // After a long gap only one slot comes back, the latest.
  assert.equal(computeLatestDueRun('*/30 * * * *', new Date('2026-06-10T03:47:00.000Z'), 'UTC'), '2026-06-10T03:30:00.000Z');
});

test('daylight-saving boundaries keep the behaviour of the installed cron-parser (New York)', () => {
  // Spring forward, 2026-03-08: 02:00 local does not exist.
  assert.equal(
    computeLatestDueRun('0 2 * * *', new Date('2026-03-08T07:00:00.000Z'), 'America/New_York'),
    '2026-03-07T07:00:00.000Z',
  );
  assert.equal(
    computeNextRun('0 2 * * *', 'America/New_York', new Date('2026-03-08T07:00:00.000Z')),
    '2026-03-09T06:00:00.000Z',
  );
  // Fall back, 2026-11-01: 01:00 local happens twice (05:00Z and 06:00Z). The reference pinned cron-parser 5.10.0,
  // where the latest due run at 06:00Z was the second 01:00 (06:00Z); from 5.10.1 on it is the first one (05:00Z),
  // which is also the only one computeNextRun ever returns.
  assert.equal(
    computeLatestDueRun('0 1 * * *', new Date('2026-11-01T06:00:00.000Z'), 'America/New_York'),
    '2026-11-01T05:00:00.000Z',
  );
  assert.equal(
    computeNextRun('0 1 * * *', 'America/New_York', new Date('2026-11-01T04:00:00.000Z')),
    '2026-11-01T05:00:00.000Z',
  );
  assert.equal(
    computeNextRun('0 1 * * *', 'America/New_York', new Date('2026-11-01T06:00:00.000Z')),
    '2026-11-02T06:00:00.000Z',
  );
});

test('time zones: validated IANA names, defaulting to the configured zone', () => {
  config.cronTimezone = 'Asia/Shanghai';
  assert.equal(normalizeJobTimezone(), 'Asia/Shanghai');
  assert.equal(normalizeJobTimezone(null), 'Asia/Shanghai');
  assert.equal(normalizeJobTimezone(' Asia/Tokyo '), 'Asia/Tokyo');
  assert.throws(() => normalizeJobTimezone('Mars/Olympus'), /invalid timezone "Mars\/Olympus"/);
  assert.throws(() => normalizeJobTimezone('  '), /timezone is required/);
  assert.equal(jobTimezone({ timezone: 'UTC' }), 'UTC');
  assert.equal(jobTimezone({}), 'Asia/Shanghai');
});

test('formatCronDateTime shows wall-clock time in the zone plus the UTC instant', () => {
  assert.equal(
    formatCronDateTime('2026-06-07T01:00:00.000Z', 'Asia/Shanghai'),
    '2026-06-07 09:00:00 (Asia/Shanghai; UTC 2026-06-07T01:00:00.000Z)',
  );
  assert.equal(formatCronDateTime(null, 'UTC'), 'never');
  assert.equal(formatCronDateTime(undefined, 'UTC', '-'), '-');
  assert.equal(formatCronDateTime('not a date', 'UTC'), 'not a date');
});

// ── backfill of older files ─────────────────────────────────

test('backfill: origin chat defaults to the target chat and runtime gains every field', () => {
  const job = backfillJob(makeLegacyJob());
  assert.equal(job.meta.origin_chat_id, 'oc_legacy_chat');
  assert.deepEqual(job.runtime, createInitialJobRuntime('2026-12-31T01:00:00Z'));
  assert.equal(backfillJob(makeLegacyJob({ origin_chat_id: 'oc_already_set' })).meta.origin_chat_id, 'oc_already_set');
});

test('backfill: the short-lived send_chat_id field restores the target and is dropped', () => {
  const transitional = backfillJob(makeLegacyJob({ target_chat_id: '', send_chat_id: 'oc_v09_chat', origin_chat_id: 'oc_v09_chat' }));
  assert.equal(transitional.meta.target_chat_id, 'oc_v09_chat');
  assert.equal('send_chat_id' in transitional.meta, false);

  const dual = backfillJob(makeLegacyJob({ target_chat_id: 'oc_dual', send_chat_id: 'oc_dual', origin_chat_id: 'oc_dual' }));
  assert.equal(dual.meta.target_chat_id, 'oc_dual');
  assert.equal('send_chat_id' in dual.meta, false);
});

test('backfill: an empty creator is attributed to the configured owner; a set creator is kept', () => {
  config.ownerOpenId = null;
  assert.equal(backfillJob(makeLegacyJob({ created_by: '' })).meta.created_by, '');
  config.ownerOpenId = 'ou_owner';
  assert.equal(backfillJob(makeLegacyJob({ created_by: '' })).meta.created_by, 'ou_owner');
  assert.equal(backfillJob(makeLegacyJob({ created_by: 'ou_alice' })).meta.created_by, 'ou_alice');
});

test('backfill: revision starts at 1 and the time zone defaults to the configured zone', () => {
  config.cronTimezone = 'Asia/Tokyo';
  const first = backfillJob(structuredClone(makeLegacyJob()));
  const second = backfillJob(structuredClone(makeLegacyJob()));
  assert.equal(first.meta.revision, 1);
  assert.equal(second.meta.revision, 1);
  assert.equal(first.meta.timezone, 'Asia/Tokyo');
  assert.equal(backfillJob(makeLegacyJob({ revision: 7, timezone: 'UTC' })).meta.revision, 7);
  assert.equal(backfillJob(makeLegacyJob({ revision: 7, timezone: 'UTC' })).meta.timezone, 'UTC');
});

test('a job without an agent field is read with the default agent', async () => {
  const dir = useJobsDir('agent');
  config.defaultAgent = 'agent-default';
  assert.equal(backfillJob(makeLegacyJob()).meta.agent, 'agent-default');
  assert.equal(backfillJob(makeLegacyJob({ agent: '' })).meta.agent, 'agent-default');
  assert.equal(backfillJob(makeLegacyJob({ agent: 42 })).meta.agent, 'agent-default');
  assert.equal(backfillJob(makeLegacyJob({ agent: 'agent-two' })).meta.agent, 'agent-two');

  fs.writeFileSync(path.join(dir, 'legacy-1.json'), JSON.stringify(makeLegacyJob({ created_by: 'ou_x' })));
  assert.equal((await readJob('legacy-1'))?.meta.agent, 'agent-default');
  assert.deepEqual((await listAllJobs()).map((job) => job.meta.agent), ['agent-default']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'legacy-1.json'), 'utf8')).meta.agent, undefined, 'reading does not rewrite the file');

  // The first write after the read persists it, without counting as a definition change.
  const updated = await mutateJob('legacy-1', (job) => { job.runtime.run_count += 1; });
  assert.equal(updated?.meta.revision, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'legacy-1.json'), 'utf8')).meta.agent, 'agent-default');
});

// ── files ───────────────────────────────────────────────────

test('a job file is 0600 and written atomically', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'job-store-modes-'));
  tmpDirs.push(root);
  const dir = path.join(root, 'jobs');
  config.jobsDir = dir;

  await writeJob(makeJob('mode-job'));
  const file = path.join(dir, 'mode-job.json');
  assert.equal(mode(dir), 0o700, 'the jobs directory is created 0700');
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['mode-job.json'], 'no temporary file is left behind');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), makeJob('mode-job'));

  // A file that was readable by others is replaced by a 0600 one, as a new inode (temp file + rename).
  fs.chmodSync(file, 0o644);
  const inodeBefore = fs.statSync(file).ino;
  await writeJob(makeJob('mode-job', { name: 'Renamed' }));
  assert.equal(mode(file), 0o600);
  assert.notEqual(fs.statSync(file).ino, inodeBefore);
  await mutateJob('mode-job', (job) => { job.runtime.run_count = 3; });
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['mode-job.json']);

  // A reader never sees a half-written file while writes are in flight.
  const big = 'x'.repeat(200_000);
  let reading = true;
  let reads = 0;
  const reader = (async () => {
    while (reading) {
      const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Job;
      assert.equal(parsed.meta.id, 'mode-job');
      reads += 1;
    }
  })();
  for (let i = 0; i < 40; i++) await mutateJob('mode-job', (job) => { job.meta.content = `${big}${i}`; });
  reading = false;
  await reader;
  assert.ok(reads > 0);

  // A write that cannot complete leaves the previous content and no temporary file.
  await writeJob(makeJob('blocked'));
  const blocked = path.join(dir, 'blocked.json');
  fs.rmSync(blocked);
  fs.mkdirSync(blocked);
  fs.writeFileSync(path.join(blocked, 'keep'), '');
  await assert.rejects(writeJob(makeJob('blocked')));
  assert.deepEqual(fs.readdirSync(dir).sort(), ['blocked.json', 'mode-job.json']);
  assert.deepEqual(fs.readdirSync(blocked), ['keep']);
});

test('the file name is the job id: a stale id inside the file is replaced and reported', async () => {
  const dir = useJobsDir('mismatch');
  const log = captureLog();
  fs.writeFileSync(path.join(dir, 'job-good.json'), JSON.stringify(makeJob('job-good')));
  fs.writeFileSync(path.join(dir, 'renamed.json'), JSON.stringify(makeJob('job-original')));

  const listed = await listAllJobs();
  assert.deepEqual(listed.map((job) => job.meta.id).sort(), ['job-good', 'renamed']);
  assert.equal((await readJob('renamed'))?.meta.id, 'renamed');
  assert.ok(log.some((line) => line.includes('Using filename id "renamed"') && line.includes('meta.id="job-original"')), log.join('\n'));
});

test('a corrupted job file is skipped by listAllJobs and reported, not thrown', async () => {
  const dir = useJobsDir('corrupt');
  const log = captureLog();
  const secret = 'PRIVATE-PROMPT-TEXT';
  // Node quotes the offending text in the message of a JSON syntax error; the store must not pass that on.
  fs.writeFileSync(path.join(dir, 'broken.json'), `${secret} {"meta": `);
  fs.writeFileSync(path.join(dir, 'empty.json'), '');
  fs.writeFileSync(path.join(dir, 'null.json'), 'null');
  fs.writeFileSync(path.join(dir, 'array.json'), '[]');
  fs.writeFileSync(path.join(dir, 'no-runtime.json'), JSON.stringify({ meta: makeJob('no-runtime').meta }));
  fs.writeFileSync(path.join(dir, 'no-schedule.json'), JSON.stringify({ ...makeJob('no-schedule'), meta: { ...makeJob('no-schedule').meta, schedule: undefined, prompt: secret } }));
  fs.writeFileSync(path.join(dir, 'bad-type.json'), JSON.stringify(makeJob('bad-type', { type: 'shell' as never })));
  fs.writeFileSync(path.join(dir, 'bad-next.json'), JSON.stringify({ ...makeJob('bad-next'), runtime: { ...makeJob('bad-next').runtime, next_run_at: 'soon' } }));
  fs.mkdirSync(path.join(dir, 'directory.json'));
  fs.writeFileSync(path.join(dir, 'Not A Job Id.json'), JSON.stringify(makeJob('x')));
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a job');
  fs.writeFileSync(path.join(dir, 'job-alongside.json'), JSON.stringify(makeJob('job-alongside')));

  const listed = await listAllJobs();
  assert.deepEqual(listed.map((job) => job.meta.id), ['job-alongside']);

  const reported = (file: string): string => {
    const lines = log.filter((line) => line.includes(file));
    assert.equal(lines.length, 1, `${file} is reported exactly once: ${log.join(' | ')}`);
    return lines[0];
  };
  assert.match(reported('broken.json'), /corrupt job file broken\.json/);
  assert.doesNotMatch(reported('broken.json'), /unreadable/);
  assert.match(reported('empty.json'), /corrupt job file/);
  for (const file of ['null.json', 'array.json', 'no-runtime.json', 'no-schedule.json', 'bad-type.json', 'bad-next.json']) {
    assert.match(reported(file), /corrupt job file/, file);
  }
  assert.match(reported('directory.json'), /unreadable job file directory\.json/);
  assert.match(reported('Not A Job Id.json'), /not a valid job id/);
  assert.equal(log.some((line) => line.includes('notes.txt')), false);
  assert.equal(log.some((line) => line.includes(secret.slice(0, 6))), false, 'file content never reaches the log, not even a prefix');
  assert.equal(log.length, 10);

  // The same files read one by one are simply absent.
  for (const id of ['broken', 'empty', 'null', 'array', 'no-runtime', 'no-schedule', 'bad-type', 'bad-next', 'directory']) {
    assert.equal(await readJob(id), null, id);
  }
  assert.equal((await readJob('job-alongside'))?.meta.id, 'job-alongside');
});

test('listAllJobs: a missing directory is an empty list; a file that vanishes mid-scan is skipped silently', async () => {
  const root = useJobsDir('missing');
  config.jobsDir = path.join(root, 'nope');
  const log = captureLog();
  assert.deepEqual(await listAllJobs(), []);
  assert.equal(await readJob('anything'), null);
  assert.equal(await jobExists('anything'), false);
  assert.equal(await deleteJob('anything'), false);

  config.jobsDir = root;
  fs.symlinkSync(path.join(root, 'gone-target'), path.join(root, 'dangling.json'));
  assert.deepEqual(await listAllJobs(), []);
  assert.deepEqual(log, []);
});

test('listAllJobs reads many files', async () => {
  useJobsDir('parallel');
  for (let i = 0; i < 20; i++) await writeJob(makeJob(`parallel-${String(i).padStart(2, '0')}`));
  assert.equal((await listAllJobs()).length, 20);
});

test('write, read, exists and delete round-trip', async () => {
  useJobsDir('crud');
  assert.equal(await jobExists('crud-job'), false);
  await writeJob(makeJob('crud-job', { revision: 0 }));
  assert.equal(await jobExists('crud-job'), true);
  const read = await readJob('crud-job');
  assert.deepEqual(read, makeJob('crud-job', { revision: 1 }), 'a revision below 1 is stored as 1');
  assert.equal(await deleteJob('crud-job'), true);
  assert.equal(await deleteJob('crud-job'), false);
  assert.equal(await readJob('crud-job'), null);
  assert.equal(await mutateJob('crud-job', () => undefined), null);
});

test('a mutator cannot move a job to another file by changing its id', async () => {
  const dir = useJobsDir('move');
  await writeJob(makeJob('stays-here'));
  const moved = await mutateJob('stays-here', (job) => { job.meta.id = 'somewhere-else'; job.runtime.run_count = 1; });
  assert.equal(moved?.meta.id, 'stays-here');
  await mutateJob('stays-here', (job) => { job.meta.id = '../outside'; job.runtime.run_count = 2; });
  assert.deepEqual(fs.readdirSync(dir), ['stays-here.json']);
  const stored = await readJob('stays-here');
  assert.equal(stored?.meta.id, 'stays-here');
  assert.equal(stored?.runtime.run_count, 2);
});

// ── revisions and serialised mutation ───────────────────────

test('revision: starts at 1, grows by one per definition change, and not at all for runtime changes', async () => {
  useJobsDir('revision');
  const definition: Job = {
    meta: {
      id: 'revision-job',
      revision: 1,
      name: 'Initial name',
      type: 'prompt',
      schedule: '0 9 * * *',
      schedule_human: 'daily at 09:00',
      timezone: 'UTC',
      prompt: 'Initial prompt',
      model: 'model-initial',
      target_chat_id: 'oc_initial',
      origin_chat_id: 'oc_origin',
      agent: 'agent-one',
      status: 'active',
      created_by: 'ou_owner',
      created_at: '2026-07-19T00:00:00.000Z',
    },
    runtime: createInitialJobRuntime('2026-07-19T09:00:00.000Z'),
  };
  delete (definition.meta as Partial<Job['meta']>).revision;
  await writeJob(definition);
  assert.equal((await readJob('revision-job'))?.meta.revision, 1);

  const semanticMutations: Array<(job: Job) => void> = [
    (job) => { job.meta.prompt = 'Updated prompt'; },
    (job) => { job.meta.model = 'model-updated'; },
    (job) => { job.meta.schedule = '*/30 * * * *'; job.meta.schedule_human = 'every 30m'; },
    (job) => { job.meta.target_chat_id = 'oc_updated'; },
    (job) => { job.meta.name = 'Updated name'; },
    (job) => { job.meta.status = 'paused'; },
    (job) => { job.meta.agent = 'agent-two'; },
    (job) => { job.meta.timezone = 'Asia/Tokyo'; },
  ];
  let expected = 1;
  for (const change of semanticMutations) {
    const updated = await mutateJob('revision-job', change);
    expected += 1;
    assert.equal(updated?.meta.revision, expected);
  }

  const projected = await mutateJob('revision-job', (job) => {
    job.runtime.last_run_at = '2026-07-19T09:00:00.000Z';
    job.runtime.run_count += 1;
    job.runtime.last_error = null;
    job.runtime.next_run_at = '2026-07-20T09:00:00.000Z';
    job.runtime.run_status = 'success';
    job.runtime.delivery_status = 'sent';
    job.meta.revision = 99; // a mutator cannot set the revision itself
  });
  assert.equal(projected?.meta.revision, expected);
  assert.equal((await readJob('revision-job'))?.runtime.run_count, 1);

  // Returning false abandons the change: nothing is written.
  const abandoned = await mutateJob('revision-job', (job) => { job.meta.name = 'Never stored'; return false; });
  assert.equal(abandoned?.meta.name, 'Never stored');
  const stored = await readJob('revision-job');
  assert.equal(stored?.meta.name, 'Updated name');
  assert.equal(stored?.meta.revision, expected);
});

test('concurrent mutations of one job are applied one after another, none lost', async () => {
  useJobsDir('concurrent');
  await writeJob(makeJob('busy', { type: 'prompt', prompt: 'p', model: 'model-initial' }));

  let releaseFirst!: () => void;
  let enterFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => { enterFirst = resolve; });
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const order: string[] = [];
  const firstEdit = mutateJob('busy', async (job) => {
    job.meta.name = 'Concurrent name';
    enterFirst();
    await firstGate;
    order.push('first');
  });
  await firstEntered;
  const secondEdit = mutateJob('busy', (job) => {
    order.push('second');
    assert.equal(job.meta.name, 'Concurrent name', 'the second mutator sees what the first one wrote');
    job.meta.model = 'model-concurrent';
  });
  releaseFirst();
  await Promise.all([firstEdit, secondEdit]);
  assert.deepEqual(order, ['first', 'second']);

  const after = await readJob('busy');
  assert.equal(after?.meta.name, 'Concurrent name');
  assert.equal(after?.meta.model, 'model-concurrent');
  assert.equal(after?.meta.revision, 3);

  // 25 unsynchronised increments all land.
  await Promise.all(Array.from({ length: 25 }, () => mutateJob('busy', (job) => { job.runtime.run_count += 1; })));
  assert.equal((await readJob('busy'))?.runtime.run_count, 25);

  // A mutator that throws rejects its own call and does not block the queue or change the file.
  await assert.rejects(mutateJob('busy', () => { throw new Error('boom'); }), /boom/);
  const next = await mutateJob('busy', (job) => { job.runtime.run_count += 1; });
  assert.equal(next?.runtime.run_count, 26);

  // A delete queued behind a mutation runs after it; a mutation queued behind the delete finds nothing.
  const slow = mutateJob('busy', async (job) => { await new Promise((resolve) => setTimeout(resolve, 20)); job.runtime.run_count = 100; });
  const removed = deleteJob('busy');
  const late = mutateJob('busy', (job) => { job.runtime.run_count = 200; });
  assert.equal((await slow)?.runtime.run_count, 100);
  assert.equal(await removed, true);
  assert.equal(await late, null);
  assert.equal(await jobExists('busy'), false);
});
