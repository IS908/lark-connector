// An agent asked on the side: it answers in a session of its own inside the conversation, while the
// conversation stays with its agent. What each of the two is told about the other.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { PromptContext } from '../src/app/agent-turn-runner.js';
import { buildSideSessionKey } from '../src/domain/session.js';
import { deferred, failedRun, makeKit, okRun, processResult, tick, turn, type SpawnFn } from './helpers/runner-kit.js';

/** Answers with the adapter's marker and a per-agent session id, so cross-talk would show. */
const echo: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `reply from ${opts.invocation.command}`);
const side = (agentId: string, over: Parameters<typeof turn>[1] = {}) => turn('oc_1', { side: { agentId }, ...over });

test('the key of an agent\'s own session inside a conversation', () => {
  assert.equal(buildSideSessionKey('oc_1', undefined, 'b'), 'chat:oc_1:agent:b');
  assert.equal(buildSideSessionKey('oc_1', 'omt_t', 'b'), 'chat:oc_1:thread:omt_t:agent:b');
});

test('an agent asked on the side answers in its own session; the conversation keeps its agent and its session', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn());
  const asked = await kit.runner.runChatTurn(side('b'));
  await kit.runner.runChatTurn(side('b'));
  await kit.runner.runChatTurn(turn());

  assert.deepEqual([asked.ok, asked.agentId, asked.text], [true, 'b', 'reply from fake-b']);
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-a']);
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-b'], 'asked again, it goes on where it left off');

  const main = await kit.sessions.get('chat:oc_1');
  assert.deepEqual([main?.agent, main?.sessionAgent, main?.sessionId], [null, 'a', 'sid-fake-a']);
  const own = await kit.sessions.get('chat:oc_1:agent:b');
  assert.deepEqual([own?.key, own?.sessionAgent, own?.sessionId, own?.chatId], ['chat:oc_1:agent:b', 'b', 'sid-fake-b', 'oc_1']);
});

test('it works in the conversation\'s directory, and each thread of a chat has its own side sessions', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(side('b'));
  await kit.runner.runChatTurn(side('b', { threadId: 'omt_t' }));

  assert.deepEqual(kit.adapters.b.requests.map((r) => r.cwd), [path.join(kit.config.agentCwd, 'oc_1'), path.join(kit.config.agentCwd, 'oc_1')]);
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), [null, null]);
  assert.ok(await kit.sessions.get('chat:oc_1:thread:omt_t:agent:b'));
});

test('the model is the one named with the question, else the one the conversation set for that agent', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, models: { b: 'conversation-model' } }));
  await kit.runner.runChatTurn(side('b'));
  await kit.runner.runChatTurn(turn('oc_1', { side: { agentId: 'b', model: 'named-model' } }));
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.model), ['conversation-model', 'named-model']);
});

test('an agent nobody registered, or one that is not available, fails as it would for a conversation of its own', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: { probe: { available: false, detail: 'not installed' } } } });
  const unknown = await kit.runner.runChatTurn(side('zeta'));
  const unavailable = await kit.runner.runChatTurn(side('b'));
  assert.deepEqual([unknown.ok, unknown.failure, unavailable.failure], [false, 'agent-unavailable', 'agent-unavailable']);
  assert.equal(kit.calls.length, 0);
});

test('the asked agent is told whose conversation it is and what was last said in it', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'draft a plan for the migration' }));
  await kit.runner.runChatTurn(side('b', { userText: 'review the plan above', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));

  assert.equal(contexts[0].side?.mainAgent, kit.adapters.a.displayName);
  assert.deepEqual(contexts[0].lastExchange, { user: 'draft a plan for the migration', answer: 'reply from fake-a', agent: kit.adapters.a.displayName });
  assert.equal(contexts[0].consultations, undefined, 'what it said itself is not handed back to it');
});

test('before anything was said in the conversation, the asked agent gets no last exchange', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(side('b', { userText: 'hello', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  assert.equal(contexts[0].lastExchange, undefined);
  assert.equal(contexts[0].side?.mainAgent, kit.adapters.a.displayName);
});

test('the conversation\'s agent is told on its next turn what the others answered, once', async () => {
  const contexts: PromptContext[] = [];
  const capture = (ctx: PromptContext): string => { contexts.push(ctx); return 'p'; };
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {}, c: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'draft a plan' }));
  await kit.runner.runChatTurn(side('b', { userText: 'review the plan' }));
  await kit.runner.runChatTurn(side('c', { userText: 'review the plan' }));
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'apply what they said', buildPrompt: capture }));
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'thanks', buildPrompt: capture }));

  assert.deepEqual(contexts[0].consultations, [
    { agent: kit.adapters.b.displayName, question: 'review the plan', answer: 'reply from fake-b' },
    { agent: kit.adapters.c.displayName, question: 'review the plan', answer: 'reply from fake-c' },
  ]);
  assert.equal(contexts[0].side, undefined);
  assert.equal(contexts[1].consultations, undefined, 'delivered once');
});

test('answers that did not reach the conversation\'s agent are kept for its next turn', async () => {
  const contexts: PromptContext[] = [];
  let failNext = false;
  const kit = await makeKit({ spawn: async (opts) => (failNext && opts.invocation.command === 'fake-a' ? failedRun('boom', 'kaboom') : echo(opts)), agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(side('b', { userText: 'what do you think' }));
  failNext = true;
  await kit.runner.runChatTurn(turn());
  failNext = false;
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  assert.equal(contexts[0].consultations?.length, 1);
});

test('a side answer that failed, or said nothing, is not passed on', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: async (opts) => (opts.invocation.command === 'fake-b' ? failedRun('boom', 'kaboom') : echo(opts)), agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(side('b', { userText: 'q' }));
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  assert.equal(contexts[0].consultations, undefined);
});

test('long questions and answers are kept in part, and only the latest few answers', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: async () => okRun('sid', 'x'.repeat(50_000)), agents: { a: {}, b: {} } });
  for (let i = 0; i < 9; i++) await kit.runner.runChatTurn(side('b', { userText: `question ${i} ${'q'.repeat(5000)}` }));

  const pending = kit.runner.pendingConsultations('chat:oc_1');
  assert.equal(pending.length, 6);
  assert.match(pending.at(-1)!.question, /^question 8 /);
  assert.ok(pending.every((c) => c.question.length <= 1100 && c.answer.length <= 4100));

  await kit.runner.runChatTurn(turn('oc_1', { userText: 'u'.repeat(50_000) }));
  assert.deepEqual(kit.runner.pendingConsultations('chat:oc_1'), [], 'handed to the conversation\'s agent, so no longer waiting');
  await kit.runner.runChatTurn(side('b', { userText: 'again', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  assert.ok(contexts[0].lastExchange!.user.length <= 2100 && contexts[0].lastExchange!.answer.length <= 6100);
});

test('a side turn takes its turn in the conversation: it waits for the running turn, counts as the conversation being busy, and /stop reaches it', async () => {
  const gate = deferred<void>();
  const order: string[] = [];
  const kit = await makeKit({
    spawn: async (opts) => {
      order.push(`start ${opts.invocation.command}`);
      if (opts.invocation.command === 'fake-a') await gate.promise;
      else await new Promise<void>((resolve) => { opts.signal?.addEventListener('abort', () => resolve()); });
      order.push(`end ${opts.invocation.command}`);
      return opts.signal?.aborted ? processResult({ aborted: true, exitCode: null }) : okRun('sid', 'ok');
    },
    agents: { a: {}, b: {} },
  });
  const main = kit.runner.runChatTurn(turn());
  const asked = kit.runner.runChatTurn(side('b'));
  await tick(10);
  assert.deepEqual(order, ['start fake-a'], 'the side turn has not started while the conversation is busy');
  gate.resolve();
  await main;
  await tick(10);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.equal(kit.runner.abort('chat:oc_1'), true);
  const out = await asked;
  assert.equal(out.failure, 'aborted');
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('in a group, a side session that was given one member\'s private lines is not resumed for another member', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  const from = (senderId: string) => side('b', { visibility: { policy: 'group-sender-private-v2', senderId } });
  await kit.runner.runChatTurn(from('ou_alice'));
  await kit.runner.runChatTurn(from('ou_alice'));
  await kit.runner.runChatTurn(from('ou_bob'));
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-b', null]);
});

test('asking the conversation\'s own agent is a turn of the conversation; asking it on another model is a session of its own', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn());
  const same = await kit.runner.runChatTurn(side('a'));
  const other = await kit.runner.runChatTurn(turn('oc_1', { side: { agentId: 'a', model: 'other-model' } }));

  assert.deepEqual(kit.adapters.a.requests.map((r) => [r.resumeSessionId, r.model]), [[null, null], ['sid-fake-a', null], [null, 'other-model']]);
  assert.equal(same.side, undefined);
  assert.equal(other.side, true);
});

test('what the agents of a conversation are told of each other is kept in the running process only, never in the session files', async () => {
  const kit = await makeKit({ spawn: async (opts) => okRun(`sid-${opts.invocation.command}`, 'ANSWER-MARKER from the agent'), agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'QUESTION-MARKER to the conversation' }));
  await kit.runner.runChatTurn(side('b', { userText: 'SIDE-MARKER to b' }));

  const onDisk = fs.readdirSync(kit.config.sessionsDir).map((name) => fs.readFileSync(path.join(kit.config.sessionsDir, name), 'utf8')).join('\n');
  assert.doesNotMatch(onDisk, /QUESTION-MARKER|ANSWER-MARKER|SIDE-MARKER/);
  assert.equal(kit.runner.pendingConsultations('chat:oc_1').length, 1);
});

test('lines that look like credentials are left out of what is passed between agents', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: async () => okRun('sid', 'use this\npassword: hunter2-FAKE-secret\nand deploy'), agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'deploy notes\nLARK_APP_SECRET=abcdefgh12345678\nship on Friday' }));
  await kit.runner.runChatTurn(side('b', { userText: 'q\npassword: hunter2-FAKE-secret', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));

  assert.deepEqual(contexts[0].lastExchange, { user: 'deploy notes\nship on Friday', answer: 'use this\nand deploy', agent: kit.adapters.a.displayName });
  assert.deepEqual(contexts[1].consultations, [{ agent: kit.adapters.b.displayName, question: 'q', answer: 'use this\nand deploy' }]);
});

test('silence is not passed on as an answer', async () => {
  const contexts: PromptContext[] = [];
  let silent = false;
  const kit = await makeKit({ spawn: async (opts) => (silent ? okRun('sid', ' [LARK_NO_REPLY]\n') : echo(opts)), agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'draft a plan' }));
  silent = true;
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'an emoji-like nudge' }));
  await kit.runner.runChatTurn(side('b', { userText: 'anything?', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));

  assert.equal(contexts[0].lastExchange?.user, 'draft a plan', 'the last exchange that had an answer stays the last one');
  assert.deepEqual(kit.runner.pendingConsultations('chat:oc_1'), []);
});

test('an agent is not told its own answers as another assistant\'s once the conversation is handed to it', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {}, c: {} } });
  await kit.runner.runChatTurn(side('b', { userText: 'q for b' }));
  await kit.runner.runChatTurn(side('c', { userText: 'q for c' }));
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, agent: 'b' }));
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));

  assert.deepEqual(contexts[0].consultations?.map((c) => c.agent), [kit.adapters.c.displayName]);
  assert.deepEqual(kit.runner.pendingConsultations('chat:oc_1'), [], 'its own answer is done with too: it knows what it said');
});

test('an asked agent runs on the model the chat is configured with, when the chat is configured with that agent', async () => {
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  fs.writeFileSync(kit.config.chatDefaultsPath, JSON.stringify({ version: 1, chats: { oc_1: { agent: 'b', model: 'chat-model' } } }));
  await kit.chatDefaults.load();
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, agent: 'a' }));
  await kit.runner.runChatTurn(side('b'));
  assert.equal(kit.adapters.b.requests[0].model, 'chat-model');
});

test('forgetting a conversation drops what was waiting to be passed on and what was last said', async () => {
  const contexts: PromptContext[] = [];
  const kit = await makeKit({ spawn: echo, agents: { a: {}, b: {} } });
  await kit.runner.runChatTurn(turn('oc_1', { userText: 'draft a plan' }));
  await kit.runner.runChatTurn(side('b', { userText: 'review it' }));
  kit.runner.forgetExchanges('chat:oc_1');
  await kit.runner.runChatTurn(side('b', { userText: 'again', buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  await kit.runner.forgetExchanges('chat:oc_1');
  await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { contexts.push(ctx); return 'p'; } }));
  assert.equal(contexts[0].lastExchange, undefined);
  assert.equal(contexts[1].consultations, undefined);
});

test('work made of several turns holds the conversation: it stays busy between them, later turns wait, and /stop reaches it in between', async () => {
  const order: string[] = [];
  const kit = await makeKit({ spawn: async (opts) => { order.push(opts.invocation.command); return echo(opts); }, agents: { a: {}, b: {}, c: {} } });
  const between = deferred<void>();
  const proceed = deferred<void>();
  let stoppedSeen = false;
  const held = kit.runner.holdSession('chat:oc_1', async (hold) => {
    await kit.runner.runChatTurn(side('b', { held: true }));
    between.resolve();
    await proceed.promise;
    stoppedSeen = hold.stopped;
    if (!hold.stopped) await kit.runner.runChatTurn(side('c', { held: true }));
  });
  await between.promise;
  assert.equal(kit.runner.isRunning('chat:oc_1'), true, 'busy although no agent is running at this moment');
  const later = kit.runner.runChatTurn(turn());
  await tick(10);
  assert.deepEqual(order, ['fake-b'], 'a turn of the conversation waits for the held work to end');
  assert.equal(kit.runner.abort('chat:oc_1'), true, '/stop is accepted between two turns');
  proceed.resolve();
  await held;
  await later;
  assert.equal(stoppedSeen, true);
  assert.deepEqual(order, ['fake-b', 'fake-a'], 'the turn that was not started is not run');
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});
