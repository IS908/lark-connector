import assert from 'node:assert/strict';
import fs from 'node:fs';
import { beforeEach, test } from 'node:test';
import { appConfig } from '../../src/config.js';
import type { ActionContext, ActionResult } from '../../src/infra/actions/action-channel.js';
import { jobActionHandlers } from '../../src/infra/actions/jobs.js';
import { listAllJobs, readJob } from '../../src/infra/jobs/job-store.js';
import { seedJob } from './kit.js';

beforeEach(() => { fs.rmSync(appConfig.jobsDir, { recursive: true, force: true }); });

function setup(over: { target?: { agentId: string; modelName: string | null }; running?: string[] } = {}) {
  const started: string[] = [];
  const cleared: string[] = [];
  const handlers = jobActionHandlers({
    clearWorkDir: async (jobId) => { cleared.push(jobId); },
    currentTarget: async () => over.target ?? { agentId: 'a', modelName: null },
    isUsableAgent: (id) => id === 'a' || id === 'b',
    usableAgents: () => ['a', 'b'],
    startRun: (jobId) => { if (over.running?.includes(jobId)) return 'already-running'; started.push(jobId); return 'started'; },
  });
  const act = (action: Record<string, unknown>, ctx: Partial<ActionContext> = {}): Promise<ActionResult> => {
    const handler = handlers.find((h) => h.type === action.type);
    assert.ok(handler, `handler for ${String(action.type)}`);
    return handler.handle(action as never, { chatId: 'oc_dm_alice', chatType: 'p2p', replyTo: 'om_1', senderId: 'ou_alice', cwd: '/tmp', currentImagePaths: [], ...ctx });
  };
  return { handlers, act, started, cleared };
}
const group = (senderId: string): Partial<ActionContext> => ({ chatId: 'oc_team', chatType: 'group', senderId });
const create = { type: 'create_job', name: 'Daily digest', job_type: 'prompt', schedule: 'daily at 09:00', prompt: 'Summarise open issues.' };

test('the eight job actions exist, each with usage text for the agent', () => {
  const { handlers } = setup();
  assert.deepEqual(handlers.map((h) => h.type).sort(),
    ['create_job', 'delete_job', 'disable_job', 'get_job', 'list_jobs', 'run_job', 'update_job', 'upsert_job']);
  assert.ok(handlers.every((h) => h.usage.includes(`"type":"${h.type}"`)));
  assert.match(handlers.find((h) => h.type === 'create_job')!.usage, /daily at 09:00/);
});

test('create_job: the sender owns it, it reports to the chat it was created in, and runs on the agent and model of that conversation', async () => {
  const { act } = setup({ target: { agentId: 'b', modelName: 'fast' } });
  const r = await act(create, group('ou_alice'));
  assert.equal(r.ok, true);
  const [job] = await listAllJobs();
  assert.deepEqual([job.meta.created_by, job.meta.target_chat_id, job.meta.origin_chat_id, job.meta.agent, job.meta.model, job.meta.status],
    ['ou_alice', 'oc_team', 'oc_team', 'b', 'fast', 'active']);
  assert.match(r.notice ?? '', /Daily digest/);
  assert.match(r.notice ?? '', new RegExp(job.meta.id));
});

test('create_job: an explicit agent or model is checked; another chat cannot be named as the target', async () => {
  const { act } = setup();
  assert.equal((await act({ ...create, agent: 'b', model: 'neon' })).ok, true);
  assert.deepEqual([(await listAllJobs())[0].meta.agent, (await listAllJobs())[0].meta.model], ['b', 'neon']);
  const unknown = await act({ ...create, name: 'Second', agent: 'zzz' });
  assert.deepEqual([unknown.ok, /zzz/.test(unknown.message)], [false, true]);
  assert.equal((await act({ ...create, name: 'Third', model: '--dangerous-flag' })).ok, false);
  assert.equal((await act({ ...create, name: 'Fourth', target_chat_id: 'oc_someone_else' })).ok, false);
  assert.equal((await act({ ...create, name: 'Fifth', schedule: 'tomorrow at 9:00' })).ok, false);
  assert.equal((await listAllJobs()).length, 1);
});

test('list_jobs: a group sees the jobs that report to it, a direct chat sees the sender\'s own; never a prompt', async () => {
  const mine = await seedJob({ meta: { name: 'Alice group job', created_by: 'ou_alice', target_chat_id: 'oc_team', prompt: 'SECRET-PROMPT-A' } });
  const dm = await seedJob({ meta: { name: 'Alice private job', created_by: 'ou_alice', target_chat_id: 'oc_dm_alice', prompt: 'SECRET-PROMPT-B' } });
  const other = await seedJob({ meta: { name: 'Bob elsewhere', created_by: 'ou_bob', target_chat_id: 'oc_other' } });
  const { act } = setup();
  const inGroup = await act({ type: 'list_jobs' }, group('ou_bob'));
  assert.equal(inGroup.ok, true);
  assert.match(inGroup.notice ?? '', new RegExp(mine.meta.id));
  assert.doesNotMatch(inGroup.notice ?? '', new RegExp(`${dm.meta.id}|${other.meta.id}|SECRET-PROMPT`));
  const inDm = await act({ type: 'list_jobs' });
  assert.match(inDm.notice ?? '', new RegExp(mine.meta.id));
  assert.match(inDm.notice ?? '', new RegExp(dm.meta.id));
  assert.doesNotMatch(inDm.notice ?? '', new RegExp(`${other.meta.id}|SECRET-PROMPT`));
  assert.match((await setup().act({ type: 'list_jobs' }, { senderId: 'ou_nobody', chatId: 'oc_dm_nobody' })).notice ?? '', /没有/);
});

test('get_job: the owner sees the prompt; another member of the group sees the job without it; outsiders see nothing', async () => {
  const job = await seedJob({ meta: { name: 'Team report', created_by: 'ou_alice', target_chat_id: 'oc_team', prompt: 'SECRET-PROMPT' } });
  const { act } = setup();
  assert.match((await act({ type: 'get_job', job_id: job.meta.id }, group('ou_alice'))).notice ?? '', /SECRET-PROMPT/);
  const bob = await act({ type: 'get_job', name: 'Team report' }, group('ou_bob'));
  assert.equal(bob.ok, true);
  assert.match(bob.notice ?? '', /Team report/);
  assert.doesNotMatch(bob.notice ?? '', /SECRET-PROMPT/);
  const outsider = await act({ type: 'get_job', job_id: job.meta.id }, { chatId: 'oc_dm_carol', senderId: 'ou_carol' });
  assert.equal(outsider.ok, false);
  assert.doesNotMatch(`${outsider.message}${outsider.notice ?? ''}`, /SECRET-PROMPT|ou_alice/);
});

test('update_job, disable_job and delete_job work for the owner only, and a refusal does not name the owner', async () => {
  const job = await seedJob({ meta: { name: 'Team report', created_by: 'ou_alice', target_chat_id: 'oc_team', schedule: '0 9 * * *' } });
  const { act } = setup();
  for (const action of [{ type: 'update_job', job_id: job.meta.id, schedule: 'every 2h' }, { type: 'disable_job', job_id: job.meta.id }, { type: 'delete_job', job_id: job.meta.id }]) {
    const refused = await act(action, group('ou_bob'));
    assert.equal(refused.ok, false, action.type);
    assert.doesNotMatch(refused.message, /ou_alice/);
  }
  assert.equal((await readJob(job.meta.id))?.meta.schedule, '0 9 * * *');

  const updated = await act({ type: 'update_job', job_id: job.meta.id, schedule: 'every 2h', new_name: 'Team report v2' }, group('ou_alice'));
  assert.equal(updated.ok, true);
  assert.deepEqual([(await readJob(job.meta.id))?.meta.schedule, (await readJob(job.meta.id))?.meta.name], ['0 */2 * * *', 'Team report v2']);
  assert.equal((await act({ type: 'disable_job', job_id: job.meta.id }, group('ou_alice'))).ok, true);
  assert.equal((await readJob(job.meta.id))?.meta.status, 'paused');
  assert.equal((await act({ type: 'update_job', job_id: job.meta.id, status: 'active' }, group('ou_alice'))).ok, true);
  assert.equal((await readJob(job.meta.id))?.meta.status, 'active');
  assert.equal((await act({ type: 'delete_job', job_id: job.meta.id }, group('ou_alice'))).ok, true);
  assert.equal(await readJob(job.meta.id), null);
});

test('a job action that names no job is refused', async () => {
  const { act } = setup();
  for (const type of ['get_job', 'run_job', 'update_job', 'disable_job', 'delete_job']) assert.equal((await act({ type })).ok, false, type);
});

test('run_job starts the run without waiting; only the owner may; a job already running is not started again', async () => {
  const job = await seedJob({ meta: { created_by: 'ou_alice', target_chat_id: 'oc_team' } });
  const { act, started } = setup();
  assert.equal((await act({ type: 'run_job', job_id: job.meta.id }, group('ou_bob'))).ok, false);
  const r = await act({ type: 'run_job', job_id: job.meta.id }, group('ou_alice'));
  assert.equal(r.ok, true);
  assert.deepEqual(started, [job.meta.id]);
  const busy = setup({ running: [job.meta.id] });
  assert.equal((await busy.act({ type: 'run_job', job_id: job.meta.id }, group('ou_alice'))).ok, false);
});

test('upsert_job creates the job the first time and changes the same job the second time', async () => {
  const { act } = setup();
  const upsert = { type: 'upsert_job', name: 'Stand-up reminder', job_type: 'message', schedule: 'weekdays at 09:55', content: 'Stand-up in 5 minutes.' };
  assert.equal((await act(upsert, group('ou_alice'))).ok, true);
  assert.equal((await act({ ...upsert, content: 'Stand-up now.', status: 'paused' }, group('ou_alice'))).ok, true);
  const jobs = await listAllJobs();
  assert.equal(jobs.length, 1);
  assert.deepEqual([jobs[0].meta.content, jobs[0].meta.status, jobs[0].meta.type], ['Stand-up now.', 'paused', 'message']);
  assert.equal((await act({ ...upsert, content: 'hijacked' }, group('ou_bob'))).ok, false, 'another member cannot overwrite it');
});

test('a new task starts with an empty work directory and a deleted task leaves none behind; replacing one\'s own task keeps its files', async () => {
  const { act, cleared } = setup();
  assert.equal((await act(create)).ok, true);
  const [job] = await listAllJobs();
  assert.deepEqual(cleared, [job.meta.id], 'cleared when created: files of an earlier task with the same name are gone');
  assert.equal((await act({ ...create, type: 'upsert_job', schedule: 'every 2h' })).ok, true);
  assert.deepEqual(cleared, [job.meta.id], 'not cleared when the sender replaces their own task');
  assert.equal((await act({ ...create, type: 'upsert_job', name: 'Another one' })).ok, true);
  assert.equal(cleared.length, 2, 'cleared when upsert creates a new task');
  assert.equal((await act({ type: 'delete_job', job_id: job.meta.id }, { senderId: 'ou_mallory' })).ok, false);
  assert.equal(cleared.length, 2, 'a refused deletion clears nothing');
  assert.equal((await act({ type: 'delete_job', job_id: job.meta.id })).ok, true);
  assert.deepEqual(cleared.slice(2), [job.meta.id]);
});

test('the agent is told that a task can be given to another agent, which ones, and that replies under a report continue the run', () => {
  const { handlers } = setup();
  for (const type of ['create_job', 'upsert_job']) {
    const usage = handlers.find((h) => h.type === type)!.usage;
    assert.match(usage, /"agent"/, type);
    assert.match(usage, /\ba, b\b/, 'the ids that can be named');
  }
  assert.match(handlers.find((h) => h.type === 'create_job')!.usage, /repl(y|ies) .* report/i);
  const bare = jobActionHandlers({ currentTarget: async () => ({ agentId: 'a', modelName: null }), isUsableAgent: () => true, startRun: () => 'started' });
  assert.doesNotMatch(bare.find((h) => h.type === 'create_job')!.usage, /"agent"/, 'nothing to choose from: not offered');
});

test('a run whose report did not arrive is not shown as a plain success: get_job says the report was not delivered, and why', async () => {
  const { act } = await setup();
  const failed = await seedJob({ meta: { name: 'Morning note', created_by: 'ou_alice', target_chat_id: 'oc_dm_alice' }, runtime: { last_run_at: '2026-06-01T01:00:00.000Z', run_status: 'success', delivery_status: 'failed', delivery_error: 'getaddrinfo ENOTFOUND open.feishu.cn' } });
  const sent = await seedJob({ meta: { name: 'Evening note', created_by: 'ou_alice', target_chat_id: 'oc_dm_alice' }, runtime: { last_run_at: '2026-06-01T01:00:00.000Z', run_status: 'success', delivery_status: 'sent', delivery_error: null } });
  const notice = (await act({ type: 'get_job', job_id: failed.meta.id })).notice ?? '';
  assert.match(notice, /报告没有送达/);
  assert.match(notice, /ENOTFOUND/);
  assert.doesNotMatch((await act({ type: 'get_job', job_id: sent.meta.id })).notice ?? '', /没有送达/);
  const waiting = await seedJob({ meta: { name: 'Noon note', created_by: 'ou_alice', target_chat_id: 'oc_dm_alice' }, runtime: { last_run_at: '2026-06-01T01:00:00.000Z', run_status: 'success', delivery_status: 'sending', delivery_error: null } });
  assert.match((await act({ type: 'get_job', job_id: waiting.meta.id })).notice ?? '', /报告还没有送达/);
});

// The owner's reach over every job on the instance belongs to the owner's own direct chat. In a group the
// agent reads what other members wrote; with that reach it could be talked into showing or deleting a job
// that has nothing to do with the group.
test('in a group the owner manages the jobs of that group and nothing else on the instance', async () => {
  const handlers = jobActionHandlers({
    currentTarget: async () => ({ agentId: 'a', modelName: null }), isUsableAgent: () => true,
    startRun: () => 'started', isOwner: (id) => id === 'ou_owner',
  });
  const act = (action: Record<string, unknown>, ctx: Partial<ActionContext>): Promise<ActionResult> =>
    handlers.find((h) => h.type === action.type)!.handle(action as never, { chatId: 'oc_team', chatType: 'group', replyTo: 'om_1', senderId: 'ou_owner', cwd: '/tmp', currentImagePaths: [], ...ctx });
  const elsewhere = await seedJob({ meta: { name: 'Private digest', created_by: 'ou_owner', target_chat_id: 'oc_dm_owner', prompt: 'SECRET-PRIVATE-PROMPT' } });
  const others = await seedJob({ meta: { name: 'Other team', created_by: 'ou_carol', target_chat_id: 'oc_other', prompt: 'SECRET-OTHER-PROMPT' } });
  const here = await seedJob({ meta: { name: 'Team report', created_by: 'ou_bob', target_chat_id: 'oc_team', prompt: 'SECRET-BOB-PROMPT' } });
  const inGroup = {};

  for (const job of [elsewhere, others]) {
    for (const type of ['get_job', 'run_job', 'disable_job', 'delete_job']) {
      const result = await act({ type, job_id: job.meta.id }, inGroup);
      assert.equal(result.ok, false, `${type} ${job.meta.name}`);
      assert.doesNotMatch(`${result.message} ${result.notice ?? ''}`, /SECRET|Private digest|Other team/, `${type} says nothing about a job of another chat`);
    }
    assert.equal((await act({ type: 'update_job', job_id: job.meta.id, new_name: 'Taken over' }, inGroup)).ok, false);
    assert.ok(await readJob(job.meta.id), 'still there');
  }
  // A job of this group, made by someone else: the owner sees it as any member does, and may stop it.
  const seen = await act({ type: 'get_job', job_id: here.meta.id }, inGroup);
  assert.equal(seen.ok, true);
  assert.doesNotMatch(seen.notice ?? '', /SECRET-BOB-PROMPT/);
  assert.equal((await act({ type: 'disable_job', job_id: here.meta.id }, inGroup)).ok, true);
  assert.equal((await readJob(here.meta.id))?.meta.status, 'paused');
  assert.equal((await act({ type: 'delete_job', job_id: here.meta.id }, inGroup)).ok, true);

  // From the owner's own direct chat everything is in reach, as before.
  const direct = { chatId: 'oc_dm_owner', chatType: 'p2p' as const };
  assert.match((await act({ type: 'get_job', job_id: others.meta.id }, direct)).notice ?? '', /SECRET-OTHER-PROMPT/);
  assert.equal((await act({ type: 'delete_job', job_id: others.meta.id }, direct)).ok, true);
});

// Every run of a prompt job is an agent turn on the owner's account. Anyone who may talk to the bot can
// create jobs, so how often one may run has a floor (LARK_CRON_MIN_INTERVAL_MINUTES, five minutes unless set).
test('a schedule that would run more often than every five minutes is refused, when a job is created and when it is changed', async () => {
  const { act } = await setup();
  for (const schedule of ['every 1m', '* * * * *', '*/2 * * * *', '0,1 9 * * *']) {
    const refused = await act({ ...create, name: `Too often ${schedule}`, schedule });
    assert.equal(refused.ok, false, schedule);
    assert.match(refused.message, /5 minutes/, schedule);
  }
  assert.equal((await listAllJobs()).length, 0);
  for (const schedule of ['every 5m', '*/10 * * * *', 'daily at 09:00', '0 9,18 * * 1-5']) assert.equal((await act({ ...create, name: `Fine ${schedule}`, schedule })).ok, true, schedule);

  const job = (await listAllJobs())[0]!;
  const changed = await act({ type: 'update_job', job_id: job.meta.id, schedule: '* * * * *' });
  assert.equal(changed.ok, false);
  assert.match(changed.message, /5 minutes/);
  assert.equal((await readJob(job.meta.id))?.meta.schedule, job.meta.schedule, 'the job keeps the schedule it had');
  assert.equal((await act({ type: 'upsert_job', name: job.meta.name, job_type: 'prompt', schedule: 'every 1m', prompt: 'x' })).ok, false);
});

test('a schedule that is dense in one part of the hour is refused whenever it is created, not only when the dense part comes next', async () => {
  const { shortestScheduleGapMs } = await import('../../src/infra/jobs/job-store.js');
  const dense = '0,5,10,15,20,25,30,35,40,45,50,55,56,57,58,59 * * * *';
  for (const minute of [1, 30, 59]) {
    const gap = shortestScheduleGapMs(dense, 'UTC', new Date(Date.UTC(2026, 5, 1, 10, minute, 30)));
    assert.equal(gap, 60_000, `asked at minute ${minute}`);
  }
  assert.equal(shortestScheduleGapMs('0 9 * * *', 'UTC', new Date(Date.UTC(2026, 5, 1, 10, 0, 0))), 24 * 3_600_000);
  assert.equal(shortestScheduleGapMs('0 0 29 2 *', 'UTC') >= 365 * 24 * 3_600_000, true);
});
