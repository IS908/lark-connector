import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { followUpThread, registerJobFollowUp } from '../src/app/job-follow-up.js';
import { sessionThreadId } from '../src/domain/session.js';
import { makeKit, okRun, turn, type SpawnFn } from './helpers/runner-kit.js';

const echo: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}-${Math.random().toString(36).slice(2, 6)}`, 'answer');

async function setup(opts: { env?: Record<string, string>; spawn?: SpawnFn } = {}) {
  const kit = await makeKit({ spawn: opts.spawn ?? echo, agents: { a: {}, b: {} }, env: opts.env });
  const jobDir = path.join(kit.config.agentCwd, '_jobs', 'weekly-report');
  const register = (over: Partial<Parameters<typeof registerJobFollowUp>[1]> = {}) => registerJobFollowUp(kit.sessions, {
    chatId: 'oc_1', messageIds: ['om_report'], jobId: 'weekly-report', jobName: 'Weekly report', agentId: 'b', model: 'model-x',
    sessionId: 'sid-of-the-run', cwd: jobDir, ...over,
  });
  return { kit, jobDir, register };
}

test('a reply under a task report continues that run: same agent, model, session and directory', async () => {
  const { kit, jobDir, register } = await setup();
  await register();
  const outcome = await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report' }));
  assert.equal(outcome.agentId, 'b');
  const [request] = kit.adapters.b.requests;
  assert.deepEqual([request.resumeSessionId, request.model, request.cwd], ['sid-of-the-run', 'model-x', jobDir]);
  assert.equal(outcome.newSession, false);
});

test('the chat itself is untouched: its own agent, its own directory, no knowledge of the run', async () => {
  const { kit, register } = await setup();
  await register();
  await kit.runner.runChatTurn(turn('oc_1'));
  const [request] = kit.adapters.a.requests;
  assert.deepEqual([request.resumeSessionId, request.cwd], [null, path.join(kit.config.agentCwd, 'oc_1')]);
  assert.equal(kit.adapters.b.requests.length, 0);
});

test('later replies under the same report stay in that conversation; another run has its own', async () => {
  const { kit, register } = await setup();
  await register();
  await register({ messageIds: ['om_report_2'], sessionId: 'sid-of-run-2' });
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report' }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report' }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report_2' }));
  const resumed = kit.adapters.b.requests.map((r) => r.resumeSessionId);
  assert.equal(resumed[0], 'sid-of-the-run');
  assert.match(String(resumed[1]), /^sid-fake-b-/, 'the second reply continues what the first one left');
  assert.equal(resumed[2], 'sid-of-run-2', 'the second run was not touched by the talk under the first');
});

test('the prompt builder is told what kind of conversation this is, once', async () => {
  const { kit, register } = await setup();
  await register();
  const seen: unknown[] = [];
  const buildPrompt = (ctx: { job?: unknown }) => { seen.push(ctx.job); return 'hello'; };
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', buildPrompt }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', buildPrompt }));
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt }));
  assert.deepEqual(seen, [{ name: 'Weekly report', continuesRun: true }, undefined, undefined]);
});

test('when the run\'s session cannot be continued, the conversation starts over and says which task it is about', async () => {
  let n = 0;
  const { kit, register } = await setup({ spawn: async () => (++n === 1 ? { ...okRun('x', ''), exitCode: 1, events: [{ kind: 'result', ok: false, error: 'gone' }] } : okRun('sid-new', 'answer')) });
  kit.adapters.b.classifyFailure = () => 'resume-invalid';
  await register();
  const seen: unknown[] = [];
  const outcome = await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', buildPrompt: (ctx: { job?: unknown }) => { seen.push(ctx.job); return 'hello'; } }));
  assert.equal(outcome.contextReset, true);
  assert.deepEqual(seen.at(-1), { name: 'Weekly report', continuesRun: false });
  assert.equal(kit.adapters.b.requests.at(-1)?.resumeSessionId, null);
});

test('in a group, the first person to reply continues the run; a different person does not inherit that conversation', async () => {
  const { kit, register } = await setup();
  await register();
  const alice = { policy: 'group', senderId: 'ou_alice' };
  const bob = { policy: 'group', senderId: 'ou_bob' };
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: alice }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: alice }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: bob }));
  const resumed = kit.adapters.b.requests.map((r) => r.resumeSessionId);
  assert.equal(resumed[0], 'sid-of-the-run', 'the run itself carried nobody\'s private context');
  assert.notEqual(resumed[1], null);
  assert.equal(resumed[2], null, 'that session has seen what is private to the first person');
});

test('the follow-up may read the files of the chat the task belongs to, as the run could', async () => {
  const { kit, register } = await setup();
  const chatDir = path.join(kit.config.agentCwd, 'oc_1');
  fs.mkdirSync(chatDir, { recursive: true });
  await register();
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', extraReadableDirs: ['/inbox/oc_1'] }));
  assert.deepEqual(kit.adapters.b.requests[0].extraReadableDirs, ['/inbox/oc_1', chatDir]);
  await kit.runner.runChatTurn(turn('oc_1'));
  assert.deepEqual(kit.adapters.a.requests[0].extraReadableDirs, []);
});

test('a report sent as several messages is one conversation, whichever part is replied to', async () => {
  const { kit, register } = await setup();
  await register({ messageIds: ['om_part1', 'om_part2'] });
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_part2' }), 'om_part1');
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_part1' }), 'om_part1');
});

test('which messages count as a reply under a report', async () => {
  const { kit, register } = await setup();
  await register();
  const find = (m: { chatId?: string; rootMessageId?: string; parentId?: string; threadId?: string }) => followUpThread(kit.sessions, { chatId: 'oc_1', ...m });
  assert.equal(await find({ rootMessageId: 'om_report', parentId: 'om_later_answer', threadId: 'om_report' }), 'om_report', 'anywhere in the reply chain');
  assert.equal(await find({ parentId: 'om_report' }), 'om_report', 'a direct reply without a root');
  assert.equal(await find({ rootMessageId: 'om_report', threadId: 'omt_topic' }), 'om_report', 'a reply opened as a topic');
  assert.equal(await find({ rootMessageId: 'om_other', parentId: 'om_other' }), undefined, 'a reply to something else');
  assert.equal(await find({}), undefined, 'not a reply at all');
  assert.equal(await find({ chatId: 'oc_2', rootMessageId: 'om_report' }), undefined, 'another chat');
  // An ordinary conversation record with the same key shape is not a report.
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'omt_real_topic' }));
  assert.equal(await find({ rootMessageId: 'omt_real_topic' }), undefined);
});

test('the session thread of a message: a report reply first, then a real topic, else the chat', () => {
  assert.equal(sessionThreadId({ threadId: 'om_quoted', sessionThread: 'om_report' }), 'om_report');
  assert.equal(sessionThreadId({ threadId: 'omt_topic', sessionThread: 'om_report' }), 'om_report');
  assert.equal(sessionThreadId({ threadId: 'omt_topic' }), 'omt_topic');
  assert.equal(sessionThreadId({ threadId: 'om_quoted' }), undefined);
  assert.equal(sessionThreadId({}), undefined);
});

test('nothing is registered without a session to continue or a message to hang it on', async () => {
  const { kit, register } = await setup();
  await register({ sessionId: null });
  await register({ messageIds: [] });
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_report' }), undefined);
});

test('a first reply that was cut short still counts: the run\'s session may by then hold what was private to that person', async () => {
  let n = 0;
  const { kit, register } = await setup({ spawn: async () => (++n === 1 ? { ...okRun('x', ''), events: [], aborted: true, exitCode: null } : okRun('sid-new', 'answer')) });
  await register();
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: { policy: 'group', senderId: 'ou_alice' } }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: { policy: 'group', senderId: 'ou_bob' } }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', visibility: { policy: 'group', senderId: 'ou_alice' } }));
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId).slice(0, 2), ['sid-of-the-run', null]);
});

test('conversations under old reports are forgotten after a while; ordinary conversations are kept', async () => {
  const { kit, register } = await setup();
  await register({ messageIds: ['om_old', 'om_old_part2'] });
  await register({ messageIds: ['om_recent'] });
  await kit.runner.runChatTurn(turn('oc_1'));
  const { sweepJobFollowUps } = await import('../src/app/job-follow-up.js');
  const day = 24 * 3600 * 1000;
  // Age the first report's records.
  for (const file of fs.readdirSync(kit.config.sessionsDir)) {
    const full = path.join(kit.config.sessionsDir, file);
    const record = JSON.parse(fs.readFileSync(full, 'utf8'));
    if (record.threadId?.startsWith('om_old')) fs.writeFileSync(full, JSON.stringify({ ...record, updatedAt: Date.now() - 31 * day }));
  }
  assert.equal(await sweepJobFollowUps(kit.config.sessionsDir, 30 * day), 2);
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_old' }), undefined);
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_recent' }), 'om_recent');
  assert.ok(await kit.sessions.get('chat:oc_1'), 'the chat\'s own conversation has no expiry');
  assert.equal(await sweepJobFollowUps(path.join(kit.home, 'no-such-dir'), 30 * day), 0);
});

test('a first reply that never reached the agent does not use up the one-time note', async () => {
  let n = 0;
  const { kit, register } = await setup({ spawn: async () => (++n === 1 ? { ...okRun('x', ''), events: [], exitCode: null, spawnError: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) } : okRun('sid-next', 'answer')) });
  await register();
  const seen: unknown[] = [];
  const buildPrompt = (ctx: { job?: unknown }) => { seen.push(ctx.job); return 'hello'; };
  const first = await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', buildPrompt }));
  assert.equal(first.ok, false);
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report', buildPrompt }));
  assert.deepEqual(seen, [{ name: 'Weekly report', continuesRun: true }, { name: 'Weekly report', continuesRun: true }]);
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), ['sid-of-the-run', 'sid-of-the-run']);
});

test('the follow-up uses the task\'s model, not a default the chat happens to have for the same agent', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} }, chatDefaults: { oc_1: { agent: 'b', model: 'chat-default-model', cwd: '/tmp' } } });
  const jobDir = path.join(kit.config.agentCwd, '_jobs', 'weekly-report');
  fs.mkdirSync(path.join(kit.config.agentCwd, 'oc_1'), { recursive: true });
  await registerJobFollowUp(kit.sessions, { chatId: 'oc_1', messageIds: ['om_report'], jobId: 'weekly-report', jobName: 'Weekly report', agentId: 'b', model: null, sessionId: 'sid-of-the-run', cwd: jobDir });
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'om_report' }));
  const [request] = kit.adapters.b.requests;
  assert.equal(request.model, null, 'the run used the agent\'s default model');
  assert.deepEqual(request.extraReadableDirs, [path.join(kit.config.agentCwd, 'oc_1')], 'what the run could read: the chat\'s directory under the work root, not a configured project directory');
});

test('the parts of one report expire together, by the age of the conversation', async () => {
  const { kit, register } = await setup();
  await register({ messageIds: ['om_p1', 'om_p2'] });
  const { sweepJobFollowUps, removeJobFollowUps } = await import('../src/app/job-follow-up.js');
  const day = 24 * 3600 * 1000;
  for (const file of fs.readdirSync(kit.config.sessionsDir)) {
    const full = path.join(kit.config.sessionsDir, file);
    const record = JSON.parse(fs.readFileSync(full, 'utf8'));
    if (record.threadId === 'om_p2') fs.writeFileSync(full, JSON.stringify({ ...record, updatedAt: Date.now() - 31 * day }));
  }
  assert.equal(await sweepJobFollowUps(kit.config.sessionsDir, 30 * day), 0, 'the conversation itself is recent');
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_p2' }), 'om_p1');

  await register({ messageIds: ['om_other'], jobId: 'another-task' });
  assert.equal(await removeJobFollowUps(kit.config.sessionsDir, 'weekly-report'), 2);
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_p1' }), undefined);
  assert.equal(await followUpThread(kit.sessions, { chatId: 'oc_1', rootMessageId: 'om_other' }), 'om_other', 'another task\'s reports are left alone');
});

test('the sessions of agents asked on the side under a report go when the conversation under that report goes', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  const { removeJobFollowUps, sweepJobFollowUps } = await import('../src/app/job-follow-up.js');
  const { buildSideSessionKey } = await import('../src/domain/session.js');
  const names = (): string[] => fs.readdirSync(kit.config.sessionsDir).map((name) => Buffer.from(name.replace(/\.json$/, ''), 'base64url').toString('utf8')).sort();
  const seed = async (thread: string, jobId: string): Promise<void> => {
    await kit.sessions.update(`chat:oc_1:thread:${thread}`, 'oc_1', thread, (r) => ({ ...r, job: { id: jobId, name: jobId, continued: true } }));
    await kit.sessions.updateSide('oc_1', thread, 'b', (r) => ({ ...r, sessionId: 'sid-b', sessionAgent: 'b' }));
  };
  await seed('om_report_1', 'weekly-report');
  await seed('om_report_2', 'other-task');
  await kit.sessions.updateSide('oc_1', undefined, 'b', (r) => ({ ...r, sessionId: 'sid-main-b', sessionAgent: 'b' }));

  assert.equal(await removeJobFollowUps(kit.config.sessionsDir, 'weekly-report'), 1);
  assert.deepEqual(names(), ['chat:oc_1:agent:b', 'chat:oc_1:thread:om_report_2', buildSideSessionKey('oc_1', 'om_report_2', 'b')].sort());

  assert.equal(await sweepJobFollowUps(kit.config.sessionsDir, 1000, Date.now() + 60_000), 1);
  assert.deepEqual(names(), ['chat:oc_1:agent:b'], 'a side session of an ordinary conversation is not a report\'s and stays');
});
