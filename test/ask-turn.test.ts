// /ask as a turn: who answers, how the answer is marked, what stays with the conversation, and what
// the conversation's own agent hears about it afterwards.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { CommandHandler } from '../src/app/command-handler.js';
import { createInboundHandlers } from '../src/app/handle-inbound-turn.js';
import type { ActionHandler } from '../src/infra/actions/action-channel.js';
import type { LarkMessage } from '../src/infra/lark/lark-message.js';
import type { ReplyRequest } from '../src/infra/lark/reply-sender.js';
import { deferred, failedRun, makeKit, okRun, processResult, tick, type SpawnFn } from './helpers/runner-kit.js';

let seq = 0;
const msg = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: `om_${++seq}`, chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_user', text: 'hello', currentUserText: over.text ?? 'hello',
  messageType: 'text', rawContent: '', ...over,
});

async function setup(spawn: SpawnFn, opts: { actionHandlers?: ActionHandler[] } = {}) {
  const kit = await makeKit({ spawn, agents: { a: {}, b: {}, c: {} }, env: { LARK_AGENT_RULES_FILE: '', LARK_OWNER_OPEN_ID: 'ou_owner', LARK_PROGRESS_MAX_UPDATES: '0' } });
  const sent: ReplyRequest[] = [];
  const revoked: string[] = [];
  const acknowledged: string[] = [];
  const remembered: Array<{ thread: string | undefined; text: string }> = [];
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const handlers = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: opts.actionHandlers ?? [],
    sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', messageIds: [`om_reply_${sent.length}`] }; },
    revokeAck: (messageId) => { revoked.push(messageId); },
    acknowledge: (m) => { acknowledged.push(m.messageId); },
    memory: {
      recordBotReply: (_chatId, thread, text) => { remembered.push({ thread, text }); },
      resetInjection: () => {},
      requiredVisibility: () => null,
    },
  });
  /** As the channel does it: the interceptor first; a message it hands on goes through the queue to the message handler. */
  const deliver = async (m: LarkMessage): Promise<boolean> => {
    const consumed = await handlers.intercept(m, () => handlers.message(m));
    await handlers.settled();
    if (!consumed) await handlers.message(m);
    return consumed;
  };
  return { kit, sent, revoked, acknowledged, remembered, deliver, ...handlers };
}
const echo: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `reply from ${opts.invocation.command}`);

test('/ask puts the question to the named agent and marks the answer with its name; the conversation keeps its agent', async () => {
  const { kit, sent, deliver } = await setup(echo);
  await deliver(msg({ text: 'draft a plan' }));
  const question = msg({ text: '/ask b review the plan above' });
  assert.equal(await deliver(question), true);
  await deliver(msg({ text: 'thanks' }));

  assert.deepEqual(sent.map((s) => s.text), ['reply from fake-a', '[b]\nreply from fake-b', 'reply from fake-a']);
  assert.equal(sent[1].reply_to, question.messageId);
  assert.match(sent[1].runtimeFooter ?? '', /^b · /);
  const [asked] = kit.adapters.b.requests;
  assert.match(asked.prompt, /review the plan above/);
  assert.doesNotMatch(asked.prompt, /\/ask b/);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionAgent, 'a');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.agent, null, 'nothing was switched');
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-a']);
});

test('the asked agent is told it is asked on the side and is shown the last exchange; the conversation\'s agent then hears what it answered', async () => {
  const { kit, deliver } = await setup(echo);
  await deliver(msg({ text: 'draft a plan for the migration' }));
  await deliver(msg({ text: '/ask b review it' }));
  await deliver(msg({ text: 'apply what b said' }));

  const [asked] = kit.adapters.b.requests;
  assert.match(asked.prompt, /\[Asked on the side\]/);
  assert.match(asked.prompt, new RegExp(kit.adapters.a.displayName));
  assert.match(asked.prompt, /draft a plan for the migration[\s\S]*reply from fake-a/);
  const next = kit.adapters.a.requests[1];
  assert.match(next.prompt, /\[What other assistants answered\]/);
  assert.match(next.prompt, /review it[\s\S]*reply from fake-b/);
  assert.doesNotMatch(kit.adapters.a.requests[0].prompt, /What other assistants answered/);
});

test('several agents are asked one after another, each answering under its own name', async () => {
  const order: string[] = [];
  const { sent, deliver } = await setup(async (opts) => { order.push(opts.invocation.command); await tick(5); return echo(opts); });
  await deliver(msg({ text: '/ask c,b is this sound?' }));
  assert.deepEqual(order, ['fake-c', 'fake-b']);
  assert.deepEqual(sent.map((s) => s.text), ['[c]\nreply from fake-c', '[b]\nreply from fake-b']);
});

test('one agent failing does not keep the others from answering', async () => {
  const { sent, deliver } = await setup(async (opts) => (opts.invocation.command === 'fake-b' ? failedRun('boom', 'kaboom') : echo(opts)));
  await deliver(msg({ text: '/ask b,c what now' }));
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, new RegExp('Fake b'));
  assert.equal(sent[1].text, '[c]\nreply from fake-c');
});

test('/stop ends the question as a whole: the agents still waiting are not asked', async () => {
  const started = deferred<void>();
  const { kit, sent, revoked, deliver, intercept } = await setup(async (opts) => {
    started.resolve();
    return new Promise((resolve) => { opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null }))); });
  });
  const question = msg({ text: '/ask b,c take your time' });
  const asking = deliver(question);
  await started.promise;
  await tick(5);
  assert.equal(await intercept(msg({ text: '/stop' })), true);
  await asking;
  assert.equal(kit.adapters.b.requests.length, 1);
  assert.equal(kit.adapters.c.requests.length, 0);
  assert.equal(sent.filter((s) => /reply from/.test(s.text)).length, 0);
  assert.deepEqual(revoked, [question.messageId], 'the acknowledgement does not stay on a question that was stopped');
});

test('the answer is remembered under the agent\'s name, so the conversation\'s record says who said what', async () => {
  const { remembered, deliver } = await setup(echo);
  await deliver(msg({ text: '/ask b hi' }));
  assert.deepEqual(remembered, [{ thread: undefined, text: '[b] reply from fake-b' }]);
});

test('an asked agent that has nothing to say sends nothing; the acknowledgement is taken back once', async () => {
  const { sent, revoked, deliver } = await setup(async () => okRun('sid', '[LARK_NO_REPLY]'));
  const m = msg({ text: '/ask b,c anything?' });
  await deliver(m);
  assert.equal(sent.length, 0);
  assert.deepEqual(revoked, [m.messageId]);
});

test('asking the agent the conversation already belongs to is an ordinary turn of the conversation', async () => {
  const { kit, sent, deliver } = await setup(echo);
  await deliver(msg({ text: 'first' }));
  await deliver(msg({ text: '/ask a and second' }));
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-a']);
  assert.equal(await kit.sessions.get('chat:oc_1:agent:a'), null);
  assert.equal(sent[1].text, 'reply from fake-a', 'no name in front: it is the conversation\'s own agent answering');
  assert.doesNotMatch(kit.adapters.a.requests[1].prompt, /Asked on the side/);
});

test('an asked agent is not offered what belongs to the conversation\'s agent, such as scheduled tasks; the rest it is', async () => {
  const handler = (type: string, mine: boolean): ActionHandler => ({
    type, usage: `USAGE-${type}`, ...(mine ? { conversationAgentOnly: true } : {}), handle: async () => ({ ok: true, message: 'ok' }),
  });
  const { kit, deliver } = await setup(echo, { actionHandlers: [handler('create_job', true), handler('send_message', false)] });
  await deliver(msg({ text: '/ask b hi' }));
  await deliver(msg({ text: 'hi' }));
  assert.match(kit.adapters.b.requests[0].prompt, /USAGE-send_message/);
  assert.doesNotMatch(kit.adapters.b.requests[0].prompt, /USAGE-create_job/);
  assert.match(kit.adapters.a.requests[0].prompt, /USAGE-create_job/);
});

test('/new starts every agent of the conversation over, and what was answered on the side is not carried into the new one', async () => {
  const { kit, deliver, intercept } = await setup(echo);
  await deliver(msg({ text: 'draft a plan' }));
  await deliver(msg({ text: '/ask b review it' }));
  assert.equal(await intercept(msg({ text: '/new' })), true);
  await deliver(msg({ text: '/ask b hello again' }));
  await deliver(msg({ text: 'and you' }));

  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), [null, null]);
  assert.doesNotMatch(kit.adapters.b.requests[1].prompt, /draft a plan/);
  const main = kit.adapters.a.requests.at(-1)!;
  assert.doesNotMatch(main.prompt, /review it/);
  assert.match(main.prompt, /hello again[\s\S]*reply from fake-b/, 'what was asked after /new is passed on as usual');
});

test('in a document comment /ask is turned away like the other commands that have no place there', async () => {
  const { kit, sent, deliver } = await setup(echo);
  await deliver(msg({ chatId: 'doc:dox_1', chatType: 'doc_comment', messageType: 'doc_comment', threadId: 'cmt_1', sessionThread: 'cmt_1', text: '/ask b hi' }));
  assert.match(sent[0].text, /评论里只支持/);
  assert.equal(kit.adapters.b.requests.length, 0);
});

test('a question with a file: the asked agent is given the attachments like any turn', async () => {
  const { kit, deliver } = await setup(echo);
  await deliver(msg({ text: '/ask b what is in this file', filePaths: ['/inbox/oc_1/b.pdf'] }));
  assert.match(kit.adapters.b.requests[0].prompt, /\/inbox\/oc_1\/b\.pdf/);
  assert.equal(fs.existsSync(kit.adapters.b.requests[0].scratchDir), false);
});

test('in a group where the bot was not addressed, a question to several agents is acknowledged once, and that is taken back when the last one stays silent', async () => {
  const { acknowledged, revoked, sent, deliver } = await setup(async (opts) => {
    opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell' });
    return okRun('sid', opts.invocation.command === 'fake-b' ? 'an answer' : '[LARK_NO_REPLY]');
  });
  const m = msg({ chatType: 'group', chatId: 'oc_group', unmentionedGroupTrigger: true, text: '/ask b,c what do you think?' });
  await deliver(m);
  assert.deepEqual(acknowledged, [m.messageId]);
  assert.equal(sent.length, 1);
  assert.deepEqual(revoked, [], 'an answer went out: the reply takes the acknowledgement off, as for any answered message');
});

test('/switch starts over as /new does: nothing from before reaches any agent of the conversation', async () => {
  const { kit, deliver, intercept } = await setup(echo);
  await deliver(msg({ text: 'draft a plan' }));
  await deliver(msg({ text: '/ask b review it' }));
  assert.equal(await intercept(msg({ text: '/switch c' })), true);
  await deliver(msg({ text: 'hello' }));
  await deliver(msg({ text: '/ask b and again' }));

  const [first] = kit.adapters.c.requests;
  assert.doesNotMatch(first.prompt, /What other assistants answered/);
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.resumeSessionId), [null, null], 'the asked agent starts over too');
  assert.doesNotMatch(kit.adapters.b.requests[1].prompt, /draft a plan/);
  assert.match(kit.adapters.b.requests[1].prompt, /hello[\s\S]*reply from fake-c/, 'what was said after the switch is the last exchange');
});

test('/handoff keeps what the others answered: the agent that takes over is told', async () => {
  const { kit, deliver, intercept } = await setup(echo);
  await deliver(msg({ text: 'draft a plan' }));
  await deliver(msg({ text: '/ask b review it' }));
  assert.equal(await intercept(msg({ text: '/handoff c' })), true);
  await deliver(msg({ text: 'carry on' }));
  assert.match(kit.adapters.c.requests.at(-1)!.prompt, /What other assistants answered[\s\S]*reply from fake-b/);
});

test('while a question to several agents is under way the conversation is busy, also between two of them', async () => {
  const gate = deferred<void>();
  const { sent, deliver, intercept } = await setup(async (opts) => { if (opts.invocation.command === 'fake-c') await gate.promise; return echo(opts); });
  const asking = deliver(msg({ text: '/ask b,c one after the other' }));
  // Until the first has answered; the second is then held at its gate.
  for (let i = 0; i < 400 && !sent.some((s) => /reply from fake-b/.test(s.text)); i++) await tick(5);
  assert.equal(sent.filter((s) => /reply from fake-b/.test(s.text)).length, 1, 'the first has answered, the second is at work');
  assert.equal(await intercept(msg({ text: '/new' })), true);
  assert.match(sent.at(-1)!.text, /当前有任务在运行/);
  gate.resolve();
  await asking;
});

test('asking the conversation\'s own agent leaves it everything that is its own, scheduled tasks included', async () => {
  const handler: ActionHandler = { type: 'create_job', usage: 'USAGE-create_job', conversationAgentOnly: true, handle: async () => ({ ok: true, message: 'ok' }) };
  const { kit, deliver } = await setup(echo, { actionHandlers: [handler] });
  await deliver(msg({ text: '/ask a schedule it' }));
  assert.match(kit.adapters.a.requests[0].prompt, /USAGE-create_job/);
});

test('an asked agent that writes an action it was not offered does not get it carried out', async () => {
  const ran: string[] = [];
  const handler = (type: string, mine: boolean): ActionHandler => ({
    type, usage: `USAGE-${type}`, ...(mine ? { conversationAgentOnly: true } : {}), handle: async () => { ran.push(type); return { ok: true, message: 'ok' }; },
  });
  const { sent, deliver } = await setup(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'create_job' }, { type: 'send_message' }] })}\n`);
    return okRun('sid', 'done');
  }, { actionHandlers: [handler('create_job', true), handler('send_message', false)] });
  await deliver(msg({ text: '/ask b do both' }));
  assert.deepEqual(ran, ['send_message']);
  assert.match(sent.at(-1)!.text, /有 1 个附加动作没有执行/);
});

test('an asked agent is given the remembered context in full every time: what the conversation\'s agent was already given says nothing about it', async () => {
  const { kit, deliver } = await setup(echo);
  const withMemory = (text: string): LarkMessage => msg({ text, memory: { full: 'MEMORY-IN-FULL', deduped: 'MEMORY-OMITTED-STUB' } });
  await deliver(withMemory('/ask b first'));
  await deliver(withMemory('/ask b second'));
  assert.match(kit.adapters.b.requests[1].prompt, /MEMORY-IN-FULL/);
  assert.doesNotMatch(kit.adapters.b.requests[1].prompt, /MEMORY-OMITTED-STUB/);
});
