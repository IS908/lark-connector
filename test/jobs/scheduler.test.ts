import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JobScheduler } from '../../src/app/job-scheduler.js';
import { readJob } from '../../src/infra/jobs/job-store.js';
import { deferred, okRun, tick } from '../helpers/runner-kit.js';
import { jobKit, seedJob, until } from './kit.js';

const T0 = Date.parse('2026-06-01T10:00:00Z');
const iso = (ms: number): string => new Date(ms).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

async function setup(now: () => number, spawn = async () => okRun('s', 'report'), env: Record<string, string> = {}, online?: () => Promise<boolean>) {
  const k = await jobKit(spawn, { env });
  const logs: string[] = [];
  const scheduler = new JobScheduler({ config: k.kit.config, jobRunner: k.jobRunner, now, log: (l) => logs.push(l), ...(online ? { online } : {}) });
  return { ...k, scheduler, schedLogs: logs };
}

test('a due job runs once and its cursor moves to the next slot after now', async () => {
  const { scheduler, delivered, kit } = await setup(() => T0 + 30_000);
  const job = await seedJob({ meta: { schedule: '*/5 * * * *' }, runtime: { next_run_at: iso(T0) } });
  const notDue = await seedJob({ runtime: { next_run_at: iso(T0 + 10 * MIN) } });
  await scheduler.tick();
  await scheduler.settled();
  assert.deepEqual(delivered.map((d) => d.jobId), [job.meta.id]);
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0 + 5 * MIN));
  assert.equal((await readJob(notDue.meta.id))?.runtime.next_run_at, iso(T0 + 10 * MIN));
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 1, 'the same slot never runs twice');
});

test('the cursor is written before the run starts: a crash during the run cannot repeat the slot', async () => {
  const gate = deferred();
  const { scheduler } = await setup(() => T0 + 1000, async () => { await gate.promise; return okRun('s', 'r'); });
  const job = await seedJob({ runtime: { next_run_at: iso(T0) } });
  await scheduler.tick();
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0 + 5 * MIN), 'already moved when the scan returns');
  await until(async () => (await readJob(job.meta.id))?.runtime.run_status === 'started', 'run marked as started');
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0 + 5 * MIN));
  gate.resolve();
  await scheduler.settled();
});

test('a job still running when its next slot arrives is not started twice, and its cursor waits', async () => {
  const gate = deferred();
  let now = T0 + 1000;
  const { scheduler, kit } = await setup(() => now, async () => { await gate.promise; return okRun('s', 'r'); });
  const job = await seedJob({ runtime: { next_run_at: iso(T0) } });
  await scheduler.tick();
  await until(() => kit.calls.length === 1, 'first run started');
  now = T0 + 6 * MIN;
  await scheduler.tick();
  await tick(20);
  assert.equal(kit.calls.length, 1);
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0 + 5 * MIN), 'the missed slot stays due');
  gate.resolve();
  await scheduler.settled();
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 2, 'it runs once the previous run has finished');
});

test('after downtime only the latest missed slot runs, and only if it is at most 6 hours late', async () => {
  const { scheduler, delivered, schedLogs } = await setup(() => T0);
  const recent = await seedJob({ meta: { schedule: '0 * * * *' }, runtime: { next_run_at: iso(T0 - 5 * HOUR) } });        // hourly, 5 slots missed, latest is now
  const stale = await seedJob({ meta: { schedule: '0 3 * * *' }, runtime: { next_run_at: iso(T0 - 31 * HOUR) } });        // daily 03:00, latest slot 7 hours ago
  await scheduler.tick();
  await scheduler.settled();
  assert.deepEqual(delivered.map((d) => d.jobId), [recent.meta.id], 'one run for five missed slots; the stale job is not run');
  assert.equal((await readJob(recent.meta.id))?.runtime.next_run_at, iso(T0 + HOUR));
  assert.equal((await readJob(stale.meta.id))?.runtime.next_run_at, iso(Date.parse('2026-06-02T03:00:00Z')));
  assert.ok(schedLogs.some((l) => l.includes(stale.meta.id) && /late|skipp/i.test(l)));
});

test('LARK_CRON_MAX_LATENESS_HOURS=0 turns the lateness limit off', async () => {
  const { scheduler, delivered } = await setup(() => T0, undefined, { LARK_CRON_MAX_LATENESS_HOURS: '0' });
  const stale = await seedJob({ meta: { schedule: '0 3 * * *' }, runtime: { next_run_at: iso(T0 - 31 * HOUR) } });
  await scheduler.tick();
  await scheduler.settled();
  assert.deepEqual(delivered.map((d) => d.jobId), [stale.meta.id]);
});

test('a paused job never runs on schedule and keeps its cursor', async () => {
  const { scheduler, kit } = await setup(() => T0 + 1000);
  const paused = await seedJob({ meta: { status: 'paused' }, runtime: { next_run_at: iso(T0) } });
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 0);
  assert.equal((await readJob(paused.meta.id))?.runtime.next_run_at, iso(T0));
});

test('start() first repairs what the last process left behind, then scans; stop() ends the scanning', async () => {
  const { scheduler, delivered, kit } = await setup(() => T0 + 1000);
  const interrupted = await seedJob({ runtime: { next_run_at: iso(T0 + HOUR), run_status: 'started' } });
  const pending = await seedJob({ runtime: { next_run_at: iso(T0 + HOUR), run_status: 'success', report: 'Stored.', report_type: 'job_result', delivery_status: 'pending' } });
  const due = await seedJob({ runtime: { next_run_at: iso(T0) } });
  await scheduler.start();
  await scheduler.settled();
  scheduler.stop();
  const byJob = Object.fromEntries(delivered.map((d) => [d.jobId, d.report.type]));
  assert.deepEqual(byJob, { [interrupted.meta.id]: 'error_report', [pending.meta.id]: 'job_result', [due.meta.id]: 'job_result' });
  assert.equal(kit.calls.length, 1, 'only the due job ran an agent');
});

test('scheduling turned off: start() does nothing', async () => {
  const { scheduler, kit, delivered } = await setup(() => T0 + 1000, undefined, { LARK_CRON_ENABLED: 'false' });
  await seedJob({ runtime: { next_run_at: iso(T0) } });
  await scheduler.start();
  await scheduler.settled();
  scheduler.stop();
  assert.deepEqual([kit.calls.length, delivered.length], [0, 0]);
});

test('one broken job does not stop the others in the same scan', async () => {
  const { scheduler, delivered } = await setup(() => T0 + 1000);
  const broken = await seedJob({ meta: { schedule: 'not a cron' }, runtime: { next_run_at: iso(T0) } });
  const fine = await seedJob({ runtime: { next_run_at: iso(T0) } });
  await scheduler.tick();
  await scheduler.settled();
  assert.deepEqual(delivered.map((d) => d.jobId), [fine.meta.id]);
  assert.equal((await readJob(broken.meta.id))?.runtime.next_run_at, iso(T0));
});

test('while Feishu cannot be reached nothing is started and the slot stays due; it runs once the network is back', async () => {
  let now = T0 + 30_000;
  let online = false;
  const { scheduler, delivered, kit, schedLogs } = await setup(() => now, undefined, {}, async () => online);
  const job = await seedJob({ meta: { schedule: '*/5 * * * *' }, runtime: { next_run_at: iso(T0) } });
  for (let i = 0; i < 3; i++) { await scheduler.tick(); now += MIN; }
  await scheduler.settled();
  assert.equal(kit.calls.length, 0);
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0), 'the slot is not used up');
  assert.equal(schedLogs.filter((l) => /put off/.test(l)).length, 1, 'said once, not at every scan');
  online = true;
  await scheduler.tick();
  await scheduler.settled();
  assert.deepEqual(delivered.map((d) => d.jobId), [job.meta.id]);
});

test('a scan that comes late, because the machine was asleep, starts nothing; the next one does', async () => {
  let now = T0;
  const { scheduler, kit } = await setup(() => now);
  await scheduler.tick();
  const job = await seedJob({ meta: { schedule: '*/5 * * * *' }, runtime: { next_run_at: iso(T0 + 5 * MIN) } });
  now = T0 + 20 * MIN;
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 0, 'right after waking the network is usually not there yet');
  assert.equal((await readJob(job.meta.id))?.runtime.next_run_at, iso(T0 + 5 * MIN));
  now += MIN;
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 1);
});

test('a probe that never says yes does not keep jobs from running for ever', async () => {
  let now = T0 + 30_000;
  const { scheduler, kit } = await setup(() => now, undefined, {}, async () => false);
  await seedJob({ meta: { schedule: '*/5 * * * *' }, runtime: { next_run_at: iso(T0) } });
  for (let i = 0; i < 10; i++) { await scheduler.tick(); now += MIN; }
  await scheduler.settled();
  assert.equal(kit.calls.length, 0);
  await scheduler.tick();
  await scheduler.settled();
  assert.equal(kit.calls.length, 1, 'where Feishu is reached through a proxy the probe is no use');
});

test('a probe that throws counts as not reachable and does not break the scan', async () => {
  const { scheduler, kit } = await setup(() => T0 + 30_000, undefined, {}, async () => { throw new Error('boom'); });
  await seedJob({ runtime: { next_run_at: iso(T0) } });
  await assert.doesNotReject(scheduler.tick());
  await scheduler.settled();
  assert.equal(kit.calls.length, 0);
});
