// Cases added after the whole-branch review of the scheduled-jobs work.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ActionContext, ActionResult } from '../../src/infra/actions/action-channel.js';
import { jobActionHandlers } from '../../src/infra/actions/jobs.js';
import { createJob, upsertJob } from '../../src/infra/jobs/job-service.js';
import { isValidJobId, jobIdForName, listAllJobs, mutateJob, readJob } from '../../src/infra/jobs/job-store.js';
import { deferred, okRun, processResult } from '../helpers/runner-kit.js';
import { jobKit, seedJob, until } from './kit.js';

const def = (name: string, caller = 'ou_alice') => ({
  name, type: 'prompt' as const, schedule: 'daily at 09:00', prompt: `prompt of ${name}`, targetChatId: 'oc_team', originChatId: 'oc_team',
  caller, agent: 'a', isKnownAgent: () => true,
});

// ---- names and ids

test('names that differ only in non-ASCII characters get different ids; the same name always gets the same id', () => {
  const ids = ['团队A日报', '团队A周报', 'GitHub 日报', 'GitHub 周报', '日报', '周报', '!!!'].map(jobIdForName);
  assert.equal(new Set(ids).size, ids.length, ids.join(' '));
  assert.ok(ids.every(isValidJobId), ids.join(' '));
  assert.equal(jobIdForName('团队A日报'), jobIdForName('团队A日报'));
  assert.equal(jobIdForName('Daily digest'), 'daily-digest', 'plain names keep their readable id');
});

test('upsert of a new name never replaces a job with a different name', async () => {
  await jobKit(async () => okRun('s', 'x'));
  const first = await createJob(def('团队A日报'));
  assert.equal(first.ok, true);
  const second = await upsertJob(def('团队A周报'));
  assert.deepEqual([second.ok, second.ok && second.created], [true, true]);
  const jobs = await listAllJobs();
  assert.deepEqual(jobs.map((j) => j.meta.name).sort(), ['团队A周报', '团队A日报'].sort());
  assert.equal(jobs.find((j) => j.meta.name === '团队A日报')?.meta.prompt, 'prompt of 团队A日报');
});

test('a name made only of non-ASCII characters cannot be created twice', async () => {
  await jobKit(async () => okRun('s', 'x'));
  assert.equal((await createJob(def('每日总结'))).ok, true);
  const again = await createJob(def('每日总结', 'ou_bob'));
  assert.deepEqual([again.ok, !again.ok && again.code], [false, 'job_exists']);
  assert.equal((await listAllJobs()).length, 1);
});

// ---- actions

function actions(over: { owner?: string } = {}) {
  const started: string[] = [];
  const handlers = jobActionHandlers({
    currentTarget: async () => ({ agentId: 'a', modelName: null }), isUsableAgent: () => true,
    startRun: (id) => { started.push(id); return 'started'; }, isOwner: (id) => id === (over.owner ?? 'ou_owner'),
  });
  const act = (action: Record<string, unknown>, ctx: Partial<ActionContext> = {}): Promise<ActionResult> =>
    handlers.find((h) => h.type === action.type)!.handle(action as never,
      { chatId: 'oc_dm', chatType: 'p2p', replyTo: 'om_1', senderId: 'ou_alice', cwd: '/tmp', currentImagePaths: [], ...ctx });
  return { act, started };
}

test('upsert_job from another chat does not move the sender\'s existing job there', async () => {
  await jobKit(async () => okRun('s', 'x'));
  const { act } = actions();
  const upsert = { type: 'upsert_job', name: 'Digest', job_type: 'message', schedule: 'every 2h', content: 'v1' };
  assert.equal((await act(upsert, { chatId: 'oc_team', chatType: 'group' })).ok, true);
  const moved = await act({ ...upsert, content: 'v2' }, { chatId: 'oc_other_group', chatType: 'group' });
  assert.equal(moved.ok, false);
  const [job] = await listAllJobs();
  assert.deepEqual([job.meta.target_chat_id, job.meta.content], ['oc_team', 'v1']);
  const taken = await act({ ...upsert, content: 'v3' }, { chatId: 'oc_team', chatType: 'group', senderId: 'ou_bob' });
  assert.equal(taken.ok, false);
  assert.doesNotMatch(taken.message, /ou_alice/);
});

test('the instance owner can list, pause, run and delete anyone\'s job; nobody else can', async () => {
  await jobKit(async () => okRun('s', 'x'));
  const job = await seedJob({ meta: { name: 'Noisy', created_by: 'ou_mallory', target_chat_id: 'oc_some_group', prompt: 'P' } });
  const { act, started } = actions();
  const owner = { senderId: 'ou_owner', chatId: 'oc_dm_owner' };
  const list = await act({ type: 'list_jobs' }, owner);
  assert.match(list.notice ?? '', new RegExp(job.meta.id));
  assert.match(list.notice ?? '', /ou_mallory/, 'the owner sees who created it');
  assert.doesNotMatch((await act({ type: 'list_jobs' }, { senderId: 'ou_carol', chatId: 'oc_dm_carol' })).notice ?? '', new RegExp(job.meta.id));
  assert.equal((await act({ type: 'disable_job', job_id: job.meta.id }, { senderId: 'ou_carol', chatId: 'oc_dm_carol' })).ok, false);

  assert.equal((await act({ type: 'disable_job', job_id: job.meta.id }, owner)).ok, true);
  assert.equal((await readJob(job.meta.id))?.meta.status, 'paused');
  assert.equal((await readJob(job.meta.id))?.meta.created_by, 'ou_mallory', 'ownership does not change');
  assert.equal((await act({ type: 'run_job', job_id: job.meta.id }, owner)).ok, true);
  assert.deepEqual(started, [job.meta.id]);
  assert.equal((await act({ type: 'delete_job', job_id: job.meta.id }, owner)).ok, true);
  assert.equal(await readJob(job.meta.id), null);
});

// ---- runner

test('jobs waiting for their turn are "queued", not "started"; a restart runs them again instead of reporting an interrupted run', async () => {
  const gate = deferred();
  const first = await jobKit(async () => { await gate.promise; return okRun('s', 'ok'); });
  const jobs = [await seedJob(), await seedJob(), await seedJob()];
  const runs = jobs.map((j) => first.jobRunner.run(j.meta.id, 'schedule'));
  await until(() => first.kit.calls.length === 1, 'first job running');
  await until(async () => (await Promise.all(jobs.map((j) => readJob(j.meta.id)))).filter((j) => j?.runtime.run_status === 'queued').length === 2, 'two queued');
  const states = (await Promise.all(jobs.map((j) => readJob(j.meta.id)))).map((j) => j?.runtime.run_status).sort();
  assert.deepEqual(states, ['queued', 'queued', 'started']);

  // A new process over the same files, with the clock at "now".
  const nowMs = Date.now();
  const second = await jobKit(async () => okRun('s', 'ok'), { keepJobs: true, now: () => nowMs });
  const queued = (await listAllJobs()).filter((j) => j.runtime.run_status === 'queued');
  for (const job of queued) await mutateJob(job.meta.id, (j) => { j.runtime.next_run_at = new Date(nowMs + 3_600_000).toISOString(); });
  for (const job of queued) await second.jobRunner.recover(job.meta.id);
  assert.equal(second.delivered.length, 0, 'no "outcome unknown" report for a run that never started');
  for (const job of queued) {
    const after = await readJob(job.meta.id);
    assert.equal(after?.runtime.run_status, null);
    assert.ok(Date.parse(after!.runtime.next_run_at) <= nowMs, 'due again right away');
  }
  gate.resolve();
  await Promise.all(runs);
});

test('a job paused or edited while it waits is not run with its old definition', async () => {
  const gate = deferred();
  let n = 0;
  const { kit, jobRunner } = await jobKit(async () => { if (++n === 1) await gate.promise; return okRun('s', 'ok'); });
  const [blocker, paused, edited] = [await seedJob(), await seedJob(), await seedJob({ meta: { prompt: 'OLD PROMPT' } })];
  const runs = [jobRunner.run(blocker.meta.id, 'schedule')];
  await until(() => kit.calls.length === 1, 'the first job holds the lane');
  runs.push(jobRunner.run(paused.meta.id, 'schedule'));
  await until(async () => (await readJob(paused.meta.id))?.runtime.run_status === 'queued', 'second queued');
  runs.push(jobRunner.run(edited.meta.id, 'schedule'));
  await until(async () => (await readJob(edited.meta.id))?.runtime.run_status === 'queued', 'third queued');
  await mutateJob(paused.meta.id, (j) => { j.meta.status = 'paused'; });
  await mutateJob(edited.meta.id, (j) => { j.meta.prompt = 'NEW PROMPT'; });
  gate.resolve();
  const results = await Promise.all(runs);
  assert.deepEqual(results.map((r) => r.status), ['success', 'skipped', 'success']);
  assert.equal(kit.calls.length, 2);
  assert.match(kit.adapters.a.requests[1].prompt, /NEW PROMPT/);
  assert.doesNotMatch(kit.adapters.a.requests[1].prompt, /OLD PROMPT/);
  assert.equal((await readJob(paused.meta.id))?.runtime.run_status, null);
});

test('recovery resends a report whose send was interrupted while the run is recent; an old one is not resent', async () => {
  const { jobRunner, delivered } = await jobKit(async () => okRun('s', 'x'));
  const base = { run_status: 'success' as const, report: 'The report.', report_type: 'job_result', delivery_status: 'sending' as const };
  const recent = await seedJob({ runtime: { ...base, run_id: 'run-recent', last_run_at: new Date(Date.now() - 5 * 60_000).toISOString() } });
  const old = await seedJob({ runtime: { ...base, run_id: 'run-old', last_run_at: new Date(Date.now() - 3 * 3_600_000).toISOString() } });
  await jobRunner.recover(recent.meta.id);
  await jobRunner.recover(old.meta.id);
  assert.deepEqual(delivered.map((d) => d.jobId), [recent.meta.id]);
  assert.equal((await readJob(recent.meta.id))?.runtime.delivery_status, 'sent');
  assert.equal((await readJob(old.meta.id))?.runtime.delivery_status, 'failed');
});

test('after stop(): a waiting job stays queued and starts no agent; a run cut short by shutdown stays "started" and sends nothing', async () => {
  const gate = deferred();
  const { kit, jobRunner, delivered } = await jobKit(async () => { await gate.promise; return processResult({ aborted: true, exitCode: null }); });
  const [running, waiting] = [await seedJob(), await seedJob()];
  const runs = [jobRunner.run(running.meta.id, 'schedule')];
  await until(() => kit.calls.length === 1, 'the first job holds the lane');
  runs.push(jobRunner.run(waiting.meta.id, 'schedule'));
  await until(async () => (await readJob(waiting.meta.id))?.runtime.run_status === 'queued', 'second queued');
  jobRunner.stop();
  kit.runner.abortAll();
  gate.resolve();
  await Promise.all(runs);
  await jobRunner.idle();
  assert.equal(kit.calls.length, 1, 'the waiting job did not start an agent');
  assert.equal(delivered.length, 0);
  assert.equal((await readJob(running.meta.id))?.runtime.run_status, 'started', 'the next start reports it as interrupted');
  assert.equal((await readJob(waiting.meta.id))?.runtime.run_status, 'queued', 'the next start runs it');
});

test('a job whose creator may no longer use the bot is paused instead of run', async () => {
  const { kit, jobRunner, delivered } = await jobKit(async () => okRun('s', 'x'), { mayRun: (job) => job.meta.created_by !== 'ou_removed' });
  const job = await seedJob({ meta: { created_by: 'ou_removed' } });
  const fine = await seedJob();
  assert.equal((await jobRunner.run(job.meta.id, 'schedule')).status, 'skipped');
  assert.equal((await jobRunner.run(fine.meta.id, 'schedule')).status, 'success');
  assert.equal(kit.calls.length, 1);
  assert.deepEqual(delivered.map((d) => d.jobId), [fine.meta.id]);
  const after = await readJob(job.meta.id);
  assert.equal(after?.meta.status, 'paused');
  assert.ok(after?.runtime.last_error);
});

test('a job run gets the operator rules, ahead of anything the job\'s author wrote', async () => {
  const withRules = await jobKit(async () => okRun('s', 'x'), { loadRules: async () => 'RULE-ONE: never delete files.' });
  await withRules.jobRunner.run((await seedJob({ meta: { name: 'N', prompt: 'P' } })).meta.id, 'schedule');
  const prompt = withRules.kit.adapters.a.requests[0].prompt;
  const rulesAt = prompt.indexOf('[Operator rules]\n');
  assert.ok(rulesAt >= 0);
  assert.match(prompt, /RULE-ONE: never delete files\./);
  assert.ok(rulesAt < prompt.indexOf('<untrusted-data'), 'rules come before the untrusted blocks');

  const without = await jobKit(async () => okRun('s', 'x'), { loadRules: async () => null });
  await without.jobRunner.run((await seedJob()).meta.id, 'schedule');
  assert.doesNotMatch(without.kit.adapters.a.requests[0].prompt, /The operator of this machine/);
});
