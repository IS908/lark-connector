import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CommandHandler } from '../src/app/command-handler.js';
import { createInboundHandlers, sessionThreadId } from '../src/app/handle-inbound-turn.js';
import type { ProgressView } from '../src/app/progress-reporter.js';
import type { ActionContext, ActionHandler } from '../src/infra/actions/action-channel.js';
import type { InlineImageResolver } from '../src/infra/actions/inline-images.js';
import type { LarkMessage } from '../src/infra/lark/lark-message.js';
import type { ReplyRequest } from '../src/infra/lark/reply-sender.js';
import type { FakeAdapterOptions } from './helpers/fake-adapter.js';
import { deferred, failedRun, makeKit, okRun, processResult, tick, type SpawnFn } from './helpers/runner-kit.js';

let seq = 0;
const msg = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: `om_${++seq}`, chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_user', text: 'hello', currentUserText: over.text ?? 'hello',
  messageType: 'text', rawContent: '', ...over,
});

type CardStub = NonNullable<Parameters<typeof createInboundHandlers>[0]['progressCard']>;
async function setup(spawn: SpawnFn, opts: { env?: Record<string, string>; agents?: Record<string, FakeAdapterOptions>; actionHandlers?: ActionHandler[]; noEdit?: boolean; hangEdit?: boolean; progressCard?: CardStub; inlineImages?: InlineImageResolver } = {}) {
  const kit = await makeKit({ spawn, agents: opts.agents ?? { a: {}, b: {}, c: {} }, env: { LARK_AGENT_RULES_FILE: '', LARK_OWNER_OPEN_ID: 'ou_owner', ...opts.env } });
  const sent: ReplyRequest[] = [];
  const revoked: string[] = [];
  /** Messages the handler asked to have acknowledged after the fact. */
  const acknowledged: string[] = [];
  /** Everything that reached the chat, in order: new messages and rewrites of earlier ones. */
  const timeline: string[] = [];
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const handlers = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: opts.actionHandlers ?? [],
    sendReply: async (request) => {
      sent.push(request);
      timeline.push(`send om_reply_${sent.length}: ${request.text}`);
      return { sentCount: 1, statusText: 'sent', messageIds: [`om_reply_${sent.length}`] };
    },
    ...(opts.noEdit ? {} : { editMessage: async (messageId: string, text: string) => { timeline.push(`edit ${messageId}: ${text}`); if (opts.hangEdit) await new Promise(() => {}); } }),
    revokeAck: (messageId) => { revoked.push(messageId); },
    acknowledge: (m) => { acknowledged.push(m.messageId); },
    ...(opts.progressCard ? { progressCard: opts.progressCard } : {}),
    ...(opts.inlineImages ? { inlineImages: opts.inlineImages } : {}),
  });
  // As the channel does it: a command that carries a message sends the message on itself once it has acted.
  // Awaiting `settled` makes a switch, which runs in the background, look synchronous to a test.
  const intercept = async (m: LarkMessage): Promise<boolean> => {
    const consumed = await handlers.intercept(m, () => handlers.message(m));
    await handlers.settled();
    return consumed;
  };
  return { kit, sent, revoked, acknowledged, timeline, ...handlers, intercept, interceptNow: handlers.intercept };
}
/** Fake process: answers with the adapter's own marker so cross-talk would show. */
const echoAgent: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `reply from ${opts.invocation.command}`);

test('sessionThreadId: only real topic threads split a chat into separate sessions', () => {
  assert.equal(sessionThreadId({ threadId: 'omt_abc' }), 'omt_abc');
  assert.equal(sessionThreadId({ threadId: 'om_quoted_root' }), undefined);
  assert.equal(sessionThreadId({}), undefined);
});

test('a plain message is answered as a reply to it, with the agent and model, the time taken and the tokens used in the footer', async () => {
  const { sent, message } = await setup(echoAgent, { env: { LARK_AGENT_A_MODEL: 'model-x' } });
  const m = msg({ threadId: 'omt_t1' });
  await message(m);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].chat_id, sent[0].reply_to, sent[0].thread_id, sent[0].text], ['oc_1', m.messageId, 'omt_t1', 'reply from fake-a']);
  assert.match(sent[0].runtimeFooter ?? '', /^a:model-x · ⏱\d+s · 📊 13$/);
  assert.equal(sent[0].format, undefined, 'the reply sender decides: short answers go out as plain text, structured ones as cards');
  assert.equal(sent[0].routing, undefined);
});

test('three chats on three agents reply independently and keep separate sessions', async () => {
  const { kit, sent, intercept, message } = await setup(echoAgent);
  for (const [chat, agent] of [['oc_1', 'a'], ['oc_2', 'b'], ['oc_3', 'c']] as const) {
    assert.equal(await intercept(msg({ chatId: chat, text: `/switch ${agent}` })), true);
  }
  sent.length = 0;
  await Promise.all(['oc_1', 'oc_2', 'oc_3'].map((chatId) => message(msg({ chatId }))));
  const byChat = Object.fromEntries(sent.map((s) => [s.chat_id, s.text]));
  assert.deepEqual(byChat, { oc_1: 'reply from fake-a', oc_2: 'reply from fake-b', oc_3: 'reply from fake-c' });
  const agents = await Promise.all(['oc_1', 'oc_2', 'oc_3'].map(async (c) => (await kit.sessions.get(`chat:${c}`))?.sessionAgent));
  assert.deepEqual(agents, ['a', 'b', 'c']);
  const ids = await Promise.all(['oc_1', 'oc_2', 'oc_3'].map(async (c) => (await kit.sessions.get(`chat:${c}`))?.sessionId));
  assert.deepEqual(ids, ['sid-fake-a', 'sid-fake-b', 'sid-fake-c']);
});

test("second message in a chat resumes that chat's session; a quote-reply stays in it", async () => {
  const { kit, message } = await setup(echoAgent);
  await message(msg());
  await message(msg({ threadId: 'om_quoted_root', parentContent: 'earlier' }));
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-a']);
  assert.match(kit.adapters.a.requests[1].prompt, /\[Quoted message\]/);
});

test('commands are intercepted and answered; ordinary text is not', async () => {
  const { sent, kit, intercept } = await setup(echoAgent);
  assert.equal(await intercept(msg({ text: 'just chatting' })), false);
  const m = msg({ text: '/help', threadId: 'omt_t9' });
  assert.equal(await intercept(m), true);
  assert.equal(kit.calls.length, 0);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /\/agent/);
  assert.deepEqual([sent[0].reply_to, sent[0].thread_id, sent[0].routing], [m.messageId, 'omt_t9', 'standalone']);
});

test('the command is read from the unenriched text, not from quoted or enriched content', async () => {
  const { intercept } = await setup(echoAgent);
  assert.equal(await intercept(msg({ text: '[Memory]\n/stop', currentUserText: 'what does this mean' })), false);
});

test('a second message while a turn runs waits; /stop kills only the running turn and the queued message then runs', async () => {
  let n = 0;
  const { sent, intercept, message } = await setup((opts) => new Promise((resolve) => {
    if (++n > 1) { resolve(okRun('sid', 'second done')); return; }
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
  }));
  const first = message(msg({ text: 'long task' }));
  await tick(20);
  const second = message(msg({ text: 'next' }));
  await tick(20);
  assert.equal(n, 1, 'the second turn has not started');
  assert.equal(await intercept(msg({ text: '/stop' })), true);
  await Promise.all([first, second]);
  assert.equal(n, 2);
  const texts = sent.map((s) => s.text);
  assert.ok(texts.some((t) => /已终止/.test(t)));
  assert.ok(texts.includes('second done'));
  assert.equal(texts.filter((t) => /已终止/.test(t)).length, 1, 'the stopped turn itself stays silent');
});

test('/agent, /model, /new during a running turn are refused', async () => {
  const gate = deferred();
  const { sent, kit, intercept, message } = await setup(async () => { await gate.promise; return okRun('sid', 'done'); });
  const running = message(msg());
  // Not a fixed pause: on a loaded machine the turn may take longer than that to start.
  for (let i = 0; i < 400 && !kit.runner.isRunning('chat:oc_1'); i++) await tick(5);
  for (const text of ['/handoff b', '/model m', '/new']) await intercept(msg({ text }));
  assert.equal(sent.length, 3);
  assert.ok(sent.every((s) => /\/stop/.test(s.text)));
  assert.equal((await kit.sessions.get('chat:oc_1'))?.agent ?? null, null);
  gate.resolve();
  await running;
});

test('blank final text → explicit error reply, no empty message sent', async () => {
  const { sent, message } = await setup(async () => okRun('sid', '   '));
  await message(msg());
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.trim().length > 0);
  assert.match(sent[0].text, /没有任何输出/);
});

test('auth failure reply mentions re-login and names the agent', async () => {
  const { sent, message } = await setup(async () => failedRun('please login', 'not logged in'), { agents: { a: { classify: () => 'auth' } } });
  await message(msg());
  assert.match(sent[0].text, /Fake a/);
  assert.match(sent[0].text, /重新登录/);
});

test('each failure kind gets its own explanation', async () => {
  const cases: Array<[SpawnFn, FakeAdapterOptions, RegExp]> = [
    [async () => processResult({ timedOut: true, exitCode: null }), {}, /超时/],
    [async () => failedRun('429', 'slow down'), { classify: () => 'rate-limit' }, /限流/],
    [async () => failedRun('boom', 'kaboom happened'), {}, /kaboom happened/],
    [async () => okRun('s', 'x'), { probe: { available: false, detail: 'command not found: fake-a' } }, /不可用.*command not found/],
  ];
  for (const [spawn, agent, pattern] of cases) {
    const { sent, message } = await setup(spawn, { agents: { a: agent } });
    await message(msg());
    assert.equal(sent.length, 1);
    assert.match(sent[0].text, pattern);
    assert.equal(sent[0].format, undefined, 'error notices stay plain text');
  }
});

test('context reset is announced in front of the reply', async () => {
  let n = 0;
  const { sent, message } = await setup(async () => (++n === 2 ? failedRun('gone') : okRun(`sid-${n}`, 'answer')),
    { agents: { a: { classify: (exit) => (/gone/.test(exit.stderrTail) ? 'resume-invalid' : 'unknown') } } });
  await message(msg());
  await message(msg());
  assert.match(sent[1].text, /上下文已重置[\s\S]*answer/);
});

test('[LARK_NO_REPLY] sends nothing and releases the acknowledgement', async () => {
  const { sent, revoked, message } = await setup(async () => okRun('sid', ' [LARK_NO_REPLY]\n'));
  const m = msg();
  await message(m);
  assert.equal(sent.length, 0);
  assert.deepEqual(revoked, [m.messageId]);
});

const reactionMsg = (): LarkMessage => msg({
  messageId: 'om_bot_reply', messageType: 'reaction', text: '[Reaction Event]\nUser reacted with THUMBSUP', currentUserText: undefined,
  reaction: { emojiType: 'THUMBSUP', operatorId: 'ou_user', targetMessageId: 'om_bot_reply', source: 'sdk', targetText: 'the earlier answer' },
});

test('an emoji reaction starts an agent turn in the same session; a reply goes under the reacted message', async () => {
  const { sent, kit, message } = await setup(echoAgent);
  await message(msg());
  sent.length = 0;
  await message(reactionMsg());
  assert.equal(kit.calls.length, 2);
  const request = kit.adapters.a.requests[1];
  assert.equal(request.resumeSessionId, 'sid-fake-a', 'the reaction continues the chat session');
  assert.match(request.prompt, /\[Reaction\]/);
  assert.match(request.prompt, /THUMBSUP/);
  assert.match(request.prompt, /the earlier answer/);
  assert.match(request.prompt, /\[LARK_NO_REPLY\]/);
  assert.deepEqual([sent.length, sent[0].reply_to, sent[0].text], [1, 'om_bot_reply', 'reply from fake-a']);
});

test('a reaction turn is never forced to reply: the sentinel, a failure, or empty output all stay silent', async () => {
  const outcomes: SpawnFn[] = [
    async () => okRun('sid', '[LARK_NO_REPLY]'),
    async () => failedRun('boom', 'kaboom'),
    async () => processResult({ timedOut: true, exitCode: null }),
    async () => okRun('sid', '   '),
  ];
  for (const spawn of outcomes) {
    const logs: string[] = [];
    const { sent, kit, message } = await setup(spawn);
    await message(reactionMsg());
    assert.equal(kit.calls.length, 1);
    assert.deepEqual(sent, []);
  }
});

test('a reaction turn sends no progress messages and its text is never read as a command', async () => {
  const { sent, intercept, message } = await setup(async (opts) => {
    opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell' });
    return okRun('sid', '[LARK_NO_REPLY]');
  }, { env: { LARK_PROGRESS_FIRST_DELAY_MS: '0', LARK_PROGRESS_MIN_INTERVAL_MS: '0' } });
  const reaction = { ...reactionMsg(), text: '/stop' };
  assert.equal(await intercept(reaction), false);
  await message(reaction);
  await tick(10);
  assert.deepEqual(sent, []);
});

test('a reply under a task report runs in that report\'s conversation, commands included, and is recorded there', async () => {
  const { kit, sent, intercept, message } = await setup(echoAgent);
  const { registerJobFollowUp } = await import('../src/app/job-follow-up.js');
  await registerJobFollowUp(kit.sessions, {
    chatId: 'oc_1', messageIds: ['om_report'], jobId: 'weekly', jobName: 'Weekly report', agentId: 'b', model: null, sessionId: 'sid-of-the-run',
    cwd: path.join(kit.config.agentCwd, '_jobs', 'weekly'),
  });
  const reply = (text: string) => msg({ text, threadId: 'om_report', rootMessageId: 'om_report', parentId: 'om_report', sessionThread: 'om_report' });

  await message(reply('why is item 2 red?'));
  assert.equal(kit.adapters.b.requests[0].resumeSessionId, 'sid-of-the-run');
  assert.match(kit.adapters.b.requests[0].prompt, /\[Scheduled task follow-up\]/);
  assert.equal(sent.at(-1)?.text, 'reply from fake-b');
  assert.deepEqual([sent.at(-1)?.thread_id, typeof sent.at(-1)?.reply_to], ['om_report', 'string'], 'answered as a reply, in the same chain');

  await message(msg({ text: 'unrelated question' }));
  assert.equal(kit.adapters.a.requests.length, 1, 'a message that is not a reply goes to the chat\'s own agent');

  assert.equal(await intercept(reply('/agent')), true);
  assert.match(sent.at(-1)!.text, /Fake b/, '/agent under the report describes that conversation');
});

test('an agent that keeps the directories it was given gets one that outlives the turn, the same for the whole conversation', async () => {
  // Such a CLI fails every later command once a directory it was given is gone.
  const { kit, message } = await setup(echoAgent, { agents: { a: { capabilities: { keepsAddedDirs: true } }, b: {} } });
  await message(msg());
  await message(msg());
  await message(msg({ chatId: 'oc_2' }));
  await message(msg({ threadId: 'omt_topic' }));
  await message(msg({ threadId: 'om_quoted' }));
  const [first, second, otherChat, topic, quoted] = kit.adapters.a.requests;
  assert.equal(path.dirname(first.extraWritableDirs[0]), kit.config.turnsDir);
  assert.equal(path.dirname(first.scratchDir), first.extraWritableDirs[0], 'its own turn directory is inside');
  assert.equal(first.env.LARK_ACTIONS_FILE, path.join(first.scratchDir, 'actions.jsonl'));
  assert.deepEqual([fs.existsSync(first.scratchDir), fs.existsSync(first.extraWritableDirs[0])], [false, true], 'the turn\'s directory goes, the one the agent was given stays');
  assert.equal(second.extraWritableDirs[0], first.extraWritableDirs[0]);
  assert.equal(new Set([first, otherChat, topic].map((r) => r.extraWritableDirs[0])).size, 3, 'another chat and a topic have their own');
  assert.equal(quoted.extraWritableDirs[0], first.extraWritableDirs[0], 'a quote-reply is the chat\'s own conversation');
});

test('what the agent may send from: its turn directory, and the conversation directory only when that is what it was given', async () => {
  const seen: Array<string[] | undefined> = [];
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async (_a, ctx) => { seen.push(ctx.ownDirs); return { ok: true, message: '' }; } };
  const act: SpawnFn = async (opts) => {
    fs.appendFileSync(opts.invocation.env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: opts.invocation.env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'send_message' }] })}\n`);
    return okRun('sid', 'done');
  };
  const plain = await setup(act, { actionHandlers: [handler] });
  await plain.message(msg());
  const keeper = await setup(act, { actionHandlers: [handler], agents: { a: { capabilities: { keepsAddedDirs: true } }, b: {} } });
  await keeper.message(msg());
  const [plainReq] = plain.kit.adapters.a.requests;
  const [keeperReq] = keeper.kit.adapters.a.requests;
  assert.deepEqual(seen[0], [path.join(plain.kit.config.agentCwd, 'oc_1'), plainReq.scratchDir]);
  assert.deepEqual(seen[1], [path.join(keeper.kit.config.agentCwd, 'oc_1'), keeperReq.scratchDir, keeperReq.extraWritableDirs[0]]);
});

test('switching and asking in one message: the switch happens first, then the rest of the line is the new agent\'s turn', async () => {
  const { kit, sent, intercept, message } = await setup(async (opts) => {
    const prompt = String(opts.invocation.stdin ?? '');
    if (opts.invocation.command === 'fake-a') return okRun('sid-a', /handoff summary/i.test(prompt) ? 'SUMMARY: we were fixing the build' : 'reply from a');
    return okRun('sid-b', 'reply from b');
  });
  // The channel calls intercept first and, when it says the message is not consumed, the message handler.
  const deliver = async (m: LarkMessage) => { if (!(await intercept(m))) await message(m); };
  await deliver(msg({ text: 'the build is red' }));

  await deliver(msg({ text: '/handoff b why is the build red?' }));
  const [first] = kit.adapters.b.requests;
  assert.match(first.prompt, /why is the build red\?/);
  assert.doesNotMatch(first.prompt, /\/handoff b/, 'the command itself is not part of what the agent is asked');
  assert.match(first.prompt, /SUMMARY: we were fixing the build/, 'with the handoff');
  assert.deepEqual(sent.slice(-2).map((s) => [s.text, s.routing ?? 'auto']), [
    ['已切换到 Fake b。Fake a 已写好交接摘要，这条消息会带着它交给 Fake b。', 'standalone'],
    ['reply from b', 'auto'],
  ]);

  // Back, without the context.
  await deliver(msg({ text: '/switch a and now something else' }));
  const back = kit.adapters.a.requests.at(-1)!;
  assert.match(back.prompt, /and now something else/);
  assert.equal(back.resumeSessionId, null);
  assert.doesNotMatch(back.prompt, /Conversation handoff/);
  assert.match(sent.at(-2)!.text, /不继承/);

  // The agent's own id as the command: the short form of a handoff.
  await deliver(msg({ text: '/b one more' }));
  assert.match(kit.adapters.b.requests.at(-1)!.prompt, /one more/);
  assert.equal(sent.at(-1)!.text, 'reply from b');
});

test('switching to the agent the conversation already uses just asks it', async () => {
  const { kit, sent, intercept } = await setup(echoAgent);
  const m = msg({ text: '/handoff a what is 2+2?' });
  assert.equal(await intercept(m), true);
  assert.match(kit.adapters.a.requests[0].prompt, /what is 2\+2\?/);
  assert.doesNotMatch(kit.adapters.a.requests[0].prompt, /\/handoff/);
  assert.deepEqual(sent.map((s) => s.text), ['reply from fake-a'], 'no note about a switch that did not happen');
});

test('a switch that does not happen consumes the message: nothing is asked of anyone', async () => {
  const gate = deferred();
  const { kit, sent, intercept, message } = await setup(async () => { await gate.promise; return okRun('sid', 'done'); },
    { agents: { a: {}, b: { probe: { available: false, detail: 'command not found' } }, c: {} } });
  assert.equal(await intercept(msg({ text: '/handoff zzz hello' })), true);
  assert.match(sent.at(-1)!.text, /没有名为 zzz/);
  assert.equal(await intercept(msg({ text: '/handoff b hello' })), true);
  assert.match(sent.at(-1)!.text, /不可用/);
  // While a turn is running a switch is refused, with or without a message.
  const running = message(msg({ text: 'long task' }));
  for (let i = 0; i < 400 && !kit.runner.isRunning('chat:oc_1'); i++) await tick(5);
  assert.equal(await intercept(msg({ text: '/switch c hello' })), true);
  assert.match(sent.at(-1)!.text, /\/stop/);
  gate.resolve();
  await running;
  assert.equal(kit.adapters.c.requests.length, 0);
  assert.equal(kit.calls.length, 1);
});

test('the agent can be named together with a model: the conversation switches to both, then asks', async () => {
  const { kit, sent, intercept, message } = await setup(echoAgent);
  const deliver = async (m: LarkMessage) => { if (!(await intercept(m))) await message(m); };
  await deliver(msg({ text: 'the build is red' }));
  await deliver(msg({ text: '/switch b:model-x why is the build red?' }));
  assert.deepEqual([kit.adapters.b.requests[0].model, /why is the build red\?/.test(kit.adapters.b.requests[0].prompt)], ['model-x', true]);
  assert.match(sent.at(-2)!.text, /已切换到 Fake b/);
  assert.match(sent.at(-2)!.text, /模型已设为 model-x/);

  // Same agent, another model: only the model changes, and that is all the note says.
  await deliver(msg({ text: '/handoff b:model-y and again' }));
  assert.equal(kit.adapters.b.requests[1].model, 'model-y');
  assert.equal(sent.at(-2)!.text, 'Fake b 的模型已设为 model-y。');

  // Nothing changes: no note at all.
  const before = sent.length;
  await deliver(msg({ text: '/b:model-y once more' }));
  assert.equal(sent.length, before + 1, 'only the answer');

  // The model stays for later messages without a prefix.
  await deliver(msg({ text: 'plain message' }));
  assert.equal(kit.adapters.b.requests.at(-1)!.model, 'model-y');

  // A model name that cannot be used stops the whole line before anything is switched.
  assert.equal(await intercept(msg({ text: '/a:-rf hello' })), true);
  assert.match(sent.at(-1)!.text, /模型名不能用/);
  assert.equal(kit.adapters.a.requests.length, 1, 'only the opening message; the refused line asked nothing');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.agent, 'b');
});

test('/stop reaches a switch that is waiting for the old agent\'s summary: the switch is cancelled and the question is not asked', async () => {
  const summary = deferred<void>();
  const { kit, sent, interceptNow, message, settled } = await setup((opts) => new Promise((resolve) => {
    if (kit.calls.length === 1) { resolve(okRun('sid-a', 'reply from a')); return; }
    // The summary run: ends only when it is stopped.
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
    summary.resolve();
  }));
  await message(msg({ text: 'the build is red' }));
  const question = msg({ text: '/handoff b why is the build red?' });
  // The channel is told at once that the message is taken care of, so it can deliver the next one.
  assert.equal(await interceptNow(question, () => message(question)), true);
  await summary.promise;
  assert.equal(await interceptNow(msg({ text: '/stop' })), true);
  await settled();
  assert.ok(sent.some((s) => /已取消切换.*这条消息没有执行/.test(s.text)), sent.map((s) => s.text).join(' | '));
  assert.equal(kit.adapters.b.requests.length, 0, 'nothing was asked of the new agent');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.agent ?? null, null, 'the conversation stays where it was');
});

test('a message that arrives while the old agent writes its summary waits and is answered by the new agent', async () => {
  const gate = deferred<void>();
  const { kit, interceptNow, message, settled } = await setup(async (opts) => {
    const prompt = String(opts.invocation.stdin ?? '');
    if (/handoff summary/i.test(prompt)) { await gate.promise; return okRun('sid-a', 'SUMMARY'); }
    return okRun(`sid-${opts.invocation.command}`, `reply from ${opts.invocation.command}`);
  });
  await message(msg({ text: 'first' }));
  const question = msg({ text: '/handoff b the question' });
  assert.equal(await interceptNow(question, () => message(question)), true);
  for (let i = 0; i < 400 && kit.calls.length < 2; i++) await tick(5);
  const late = message(msg({ text: 'sent during the summary' }));
  await tick(30);
  assert.equal(kit.adapters.b.requests.length, 0, 'it has not jumped ahead of the switch');
  assert.equal(kit.adapters.a.requests.length, 2, 'and it was not given to the old agent while its session is summarising');
  gate.resolve();
  await Promise.all([late, settled()]);
  const prompts = kit.adapters.b.requests.map((r) => r.prompt);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.some((p) => /sent during the summary/.test(p)) && prompts.some((p) => /the question/.test(p)));
  assert.match(prompts[0], /SUMMARY/, 'whichever comes first carries the handoff');
});

test('/switch to the agent already in use starts it over: a new session, and the chat is told', async () => {
  const { kit, sent, intercept, message } = await setup(echoAgent);
  await message(msg({ text: 'earlier talk' }));
  assert.equal(await intercept(msg({ text: '/switch a start over' })), true);
  const again = kit.adapters.a.requests.at(-1)!;
  assert.match(again.prompt, /start over/);
  assert.equal(again.resumeSessionId, null, 'not the session of the earlier talk');
  assert.equal(sent.at(-2)!.text, 'Fake a 已开新会话，不继承之前的上下文。');
  // Without a message it does the same, and says so.
  await intercept(msg({ text: '/switch a' }));
  assert.equal(sent.at(-1)!.text, 'Fake a 已开新会话，不继承之前的上下文。');
  // A handoff to the agent already in use has nothing to hand over.
  await intercept(msg({ text: '/handoff a' }));
  assert.match(sent.at(-1)!.text, /没有变化/);
});

test('a line that only names the agent already in use is an ordinary message even while a turn is running', async () => {
  const gate = deferred<void>();
  let n = 0;
  const { kit, sent, interceptNow, message, settled } = await setup(async () => { if (++n === 1) await gate.promise; return okRun('sid-a', `answer ${n}`); });
  const running = message(msg({ text: 'long task' }));
  for (let i = 0; i < 400 && !kit.runner.isRunning('chat:oc_1'); i++) await tick(5);
  const second = msg({ text: '/a second question' });
  assert.equal(await interceptNow(second, () => message(second)), true);
  gate.resolve();
  await Promise.all([running, settled()]);
  assert.equal(kit.adapters.a.requests.length, 2, 'it waited its turn instead of being refused');
  assert.match(kit.adapters.a.requests[1].prompt, /second question/);
  assert.ok(!sent.some((s) => /\/stop/.test(s.text)));
});

test('a summary that the new agent never got to use travels on to the next agent', async () => {
  let n = 0;
  const { kit, sent, intercept, message } = await setup(async (opts) => {
    n++;
    const prompt = String(opts.invocation.stdin ?? '');
    if (opts.invocation.command === 'fake-a') return okRun('sid-a', /handoff summary/i.test(prompt) ? 'SUMMARY of the talk with a' : 'reply from a');
    if (opts.invocation.command === 'fake-b') return failedRun('please log in', 'not logged in');
    return okRun('sid-c', 'reply from c');
  });
  await message(msg({ text: 'the build is red' }));
  await intercept(msg({ text: '/b why?' }));
  assert.match(sent.at(-1)!.text, /Fake b/, 'the first new agent failed');
  await intercept(msg({ text: '/c why?' }));
  assert.match(kit.adapters.c.requests[0].prompt, /SUMMARY of the talk with a/);
  assert.match(sent.at(-2)!.text, /之前写好的那份交接摘要还没用上/);
  assert.ok(n >= 4);
});

test('the very first message of a conversation can name the agent and model without a word about switching', async () => {
  const { kit, sent, intercept } = await setup(echoAgent);
  assert.equal(await intercept(msg({ text: '/b:model-x why is the build red?' })), true);
  assert.deepEqual(sent.map((s) => s.text), ['reply from fake-b'], 'there was nothing to switch from: the answer is all there is to say');
  assert.equal(kit.adapters.b.requests[0].model, 'model-x');
  // The same in a fresh chat for the agent the chat would use anyway, with a model.
  assert.equal(await intercept(msg({ chatId: 'oc_other', text: '/a:model-y hello' })), true);
  assert.deepEqual(sent.slice(1).map((s) => s.text), ['reply from fake-a']);
  // Without a question there is nothing else to answer with, so the switch is confirmed.
  assert.equal(await intercept(msg({ chatId: 'oc_third', text: '/b' })), true);
  assert.match(sent.at(-1)!.text, /已切换到 Fake b/);
  // And once there is a conversation, a switch is announced as before.
  assert.equal(await intercept(msg({ text: '/switch a and now?' })), true);
  assert.match(sent.at(-2)!.text, /已切换到 Fake a/);
});

const fastProgress = { LARK_PROGRESS_FIRST_DELAY_MS: '0', LARK_PROGRESS_MIN_INTERVAL_MS: '0' };
const step = (name: string) => ({ kind: 'tool', phase: 'start', name } as const);

test('progress takes one message: sent once, rewritten for later steps, closed before the answer', async () => {
  const { sent, timeline, message } = await setup(async (opts) => {
    opts.onEvent?.(step('shell'));
    await tick(5);
    opts.onEvent?.(step('read'));
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: fastProgress });
  await message(msg());
  assert.deepEqual(timeline.map((line) => line.replace(/⏱️\d+s/, '⏱️T')), [
    'send om_reply_1: Working · a · 1step · ⏱️T\n· shell',
    'edit om_reply_1: Working · a · 2steps · ⏱️T\n· shell\n· read',
    'edit om_reply_1: Completed · 2steps · ⏱️T · a',
    'send om_reply_2: the answer',
  ]);
  assert.equal(sent[0].routing, 'standalone');
  assert.equal(sent[0].format, 'text', 'a card could not be rewritten as text');
});

test('progress closes as stopped or unfinished when the turn does not end normally', async () => {
  const failing = await setup(async (opts) => { opts.onEvent?.(step('shell')); await tick(5); return failedRun('boom', 'kaboom'); }, { env: fastProgress });
  await failing.message(msg());
  assert.match(failing.timeline[1], /^edit om_reply_1: Failed · 1step · ⏱️\d+s · a$/);

  const gate = deferred<void>();
  const stopped = await setup(async (opts) => {
    opts.onEvent?.(step('shell'));
    return new Promise((resolve) => { opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null }))); gate.resolve(); });
  }, { env: fastProgress });
  const running = stopped.message(msg());
  await gate.promise;
  await tick(5);
  assert.equal(await stopped.intercept(msg({ text: '/stop' })), true);
  await running;
  assert.ok(stopped.timeline.some((line) => /^edit om_reply_1: Stopped · 1step · ⏱️\d+s · a$/.test(line)), stopped.timeline.join(' | '));
});

test('a progress update that hangs does not hold back the answer', async () => {
  const { timeline, message } = await setup(async (opts) => {
    opts.onEvent?.(step('shell'));
    await tick(5);
    opts.onEvent?.(step('read'));
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: fastProgress, hangEdit: true });
  const started = Date.now();
  await message(msg());
  assert.equal(timeline.at(-1), 'send om_reply_2: the answer');
  assert.ok(Date.now() - started < 4000, 'bounded wait');
});

test('without a way to rewrite messages, progress is one message and stays as sent', async () => {
  const { timeline, message } = await setup(async (opts) => {
    opts.onEvent?.(step('shell'));
    await tick(5);
    opts.onEvent?.(step('read'));
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: fastProgress, noEdit: true });
  await message(msg());
  assert.deepEqual(timeline.map((line) => line.replace(/⏱️\d+s/, '⏱️T')), ['send om_reply_1: Working · a · 1step · ⏱️T\n· shell', 'send om_reply_2: the answer']);
});

test('the prompt carries rules on a new session only, attachments, and action instructions', async () => {
  const { kit, message } = await setup(echoAgent, { actionHandlers: [{ type: 'send_message', usage: 'USAGE-LINE', handle: async () => ({ ok: true, message: 'ok' }) }] });
  const rules = path.join(kit.home, 'rules.md');
  fs.writeFileSync(rules, 'RULE: never delete without asking');
  (kit.config as { agentRulesFile: string | null }).agentRulesFile = rules;
  await message(msg({ imagePaths: ['/inbox/a.png'], filePaths: ['/inbox/b.pdf'] }));
  await message(msg());
  const [first, second] = kit.adapters.a.requests;
  assert.match(first.prompt, /RULE: never delete without asking/);
  assert.doesNotMatch(second.prompt, /RULE: never delete/);
  assert.match(first.prompt, /\/inbox\/a\.png/);
  assert.match(first.prompt, /\/inbox\/b\.pdf/);
  assert.match(first.prompt, /USAGE-LINE/);
  assert.deepEqual(first.extraReadableDirs, [], 'this chat has no attachment directory yet');
  assert.deepEqual(second.extraReadableDirs, []);
  assert.equal(first.extraWritableDirs.length, 1);
  assert.equal(first.extraWritableDirs[0], first.scratchDir, 'the turn is given a directory of its own');
  assert.ok(first.scratchDir.startsWith(kit.config.turnsDir + path.sep));
  assert.equal(first.env.LARK_ACTIONS_FILE, path.join(first.scratchDir, 'actions.jsonl'));
  assert.equal(fs.existsSync(first.scratchDir), false, 'the turn directory is removed afterwards');
  assert.notEqual(second.scratchDir, first.scratchDir);
});

test('read-only tier: no action instructions in the prompt', async () => {
  const { kit, message } = await setup(echoAgent, {
    env: { LARK_AGENT_SANDBOX: 'read-only' },
    actionHandlers: [{ type: 'send_message', usage: 'USAGE-LINE', handle: async () => ({ ok: true, message: 'ok' }) }],
  });
  await message(msg());
  assert.doesNotMatch(kit.adapters.a.requests[0].prompt, /USAGE-LINE/);
});

test('actions written by the agent run after the reply, with identity from the message', async () => {
  const handled: unknown[] = [];
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async (action, ctx) => { handled.push({ action, ctx }); return { ok: true, message: 'sent' }; } };
  const { sent, kit, message } = await setup(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'send_message', message: { kind: 'file' } }] })}\n`);
    return okRun('sid', 'file is on its way');
  }, { actionHandlers: [handler] });
  const m = msg({ threadId: 'omt_t2', imagePaths: ['/inbox/pic.png'] });
  await message(m);
  assert.equal(sent[0].text, 'file is on its way');
  assert.deepEqual(handled, [{
    action: { type: 'send_message', message: { kind: 'file' } },
    ctx: {
      chatId: 'oc_1', chatType: m.chatType, threadId: 'omt_t2', replyTo: m.messageId, senderId: 'ou_user', cwd: path.join(kit.config.agentCwd, 'oc_1'),
      currentImagePaths: ['/inbox/pic.png'], ownDirs: [path.join(kit.config.agentCwd, 'oc_1'), kit.adapters.a.requests[0].extraWritableDirs[0]],
    },
  }]);
  assert.equal(sent.length, 1, 'a successful action adds no extra notice');
});

test('rejected or failed actions are reported to the chat in one short notice', async () => {
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async () => ({ ok: false, message: 'File not found: /nope' }) };
  const { sent, message } = await setup(async (opts) => {
    const env = opts.invocation.env;
    const line = (token: string) => `${JSON.stringify({ version: 1, token, type: 'lark_action_request', actions: [{ type: 'send_message' }] })}\n`;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, line(env.LARK_ACTIONS_TOKEN) + line('wrong-token'));
    return okRun('sid', 'done');
  }, { actionHandlers: [handler] });
  await message(msg());
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /File not found: \/nope/);
  assert.match(sent[1].text, /token/);
  assert.equal(sent[1].routing, 'standalone');
});

test('read-only tier: actions are not executed even if the agent managed to write the file', async () => {
  const handled: unknown[] = [];
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async (a) => { handled.push(a); return { ok: true, message: '' }; } };
  const { kit, message } = await setup(async () => {
    // The turn's own file: <turns>/<conversation>/<turn>/actions.jsonl.
    const [conversation] = fs.readdirSync(kit.config.turnsDir);
    const [turnDir] = fs.readdirSync(path.join(kit.config.turnsDir, conversation));
    const file = path.join(kit.config.turnsDir, conversation, turnDir, 'actions.jsonl');
    assert.equal(fs.existsSync(file), true, 'this is the file the connector would read');
    fs.appendFileSync(file, `${JSON.stringify({ version: 1, token: 'whatever', type: 'lark_action_request', actions: [{ type: 'send_message' }] })}\n`);
    return okRun('sid', 'done');
  }, { env: { LARK_AGENT_SANDBOX: 'read-only' }, actionHandlers: [handler] });
  await message(msg());
  assert.equal(handled.length, 0);
});

test('a failed turn logs its reason, and a command that takes long tells the user it has started', async () => {
  const kit = await makeKit({ spawn: async () => failedRun('stderr detail', 'the real reason'), agents: { a: { classify: () => 'auth' }, b: {} }, env: { LARK_AGENT_RULES_FILE: '' } });
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const notes: string[] = [];
  const commands = { agentIds: () => [], handle: async (_cmd: unknown, ctx: { notify?: (t: string) => Promise<void> }) => { await ctx.notify?.('working on it'); return { reply: 'done' }; } };
  const logs: string[] = [];
  const sent: ReplyRequest[] = [];
  const { intercept, message, settled } = createInboundHandlers({
    runner: kit.runner, commands: commands as unknown as CommandHandler, config: kit.config, actionHandlers: [], revokeAck: () => {}, log: (l) => logs.push(l),
    sendReply: async (request) => { sent.push(request); notes.push(request.text); return { sentCount: 1, statusText: 'sent' }; },
  });
  await message(msg());
  assert.ok(logs.some((l) => /failure=auth/.test(l) && /the real reason/.test(l)), logs.join('\n'));
  sent.length = 0;
  await intercept(msg({ text: '/handoff b' }));
  await settled(); // a switch is carried out in the background
  assert.deepEqual(sent.map((s) => [s.text, s.routing]), [['working on it', 'standalone'], ['done', 'standalone']]);
});

test('/new and /flush do not hold up the chat while they archive: the next message of the chat is taken meanwhile', async () => {
  const kit = await makeKit({ spawn: echoAgent, agents: { a: {} }, env: { LARK_AGENT_RULES_FILE: '' } });
  for (const text of ['/new', '/flush']) {
    let release!: () => void;
    const archived = new Promise<void>((resolve) => { release = resolve; });
    const commands = { agentIds: () => [], handle: async () => { await archived; return { reply: 'done' }; } };
    const sent: ReplyRequest[] = [];
    const { intercept, settled } = createInboundHandlers({
      runner: kit.runner, commands: commands as unknown as CommandHandler, config: kit.config, actionHandlers: [], revokeAck: () => {},
      sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent' }; },
    });
    // The channel hands over one message of a chat at a time: only when this returns does it look at the next, /stop included.
    const taken = await Promise.race([intercept(msg({ text })), new Promise<'held'>((resolve) => setTimeout(() => resolve('held'), 200))]);
    assert.equal(taken, true, `${text} held the chat until the archive was done`);
    assert.equal(sent.length, 0);
    release();
    await settled();
    assert.deepEqual(sent.map((s) => s.text), ['done']);
  }
});

test('actions are not executed when the turn failed', async () => {
  const handled: unknown[] = [];
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async (a) => { handled.push(a); return { ok: true, message: '' }; } };
  const { message } = await setup(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'send_message' }] })}\n`);
    return processResult({ timedOut: true, exitCode: null });
  }, { actionHandlers: [handler] });
  await message(msg());
  assert.equal(handled.length, 0);
});

/** Handlers whose sends fail as given, one outcome per attempt (the last one repeats), with waits that take no time. */
async function withSends(outcomes: Array<Error | 'ok'>, spawn: SpawnFn = echoAgent, online?: () => Promise<boolean>) {
  const kit = await makeKit({ spawn, agents: { a: {} }, env: { LARK_AGENT_RULES_FILE: '' } });
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const logs: string[] = [];
  const attempts: ReplyRequest[] = [];
  const revoked: string[] = [];
  const waits: number[] = [];
  let clock = 9_000_000;
  const handlers = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: [], revokeAck: (id) => { revoked.push(id); }, log: (l) => logs.push(l),
    sendReply: async (request) => {
      attempts.push(request);
      const outcome = outcomes[Math.min(attempts.length - 1, outcomes.length - 1)]!;
      if (outcome !== 'ok') throw outcome;
      return { sentCount: 1, statusText: 'sent', messageIds: [`om_reply_${attempts.length}`] };
    },
    sleep: async (ms) => { waits.push(ms); clock += ms; },
    now: () => clock,
    ...(online ? { online } : {}),
  });
  return { ...handlers, logs, attempts, revoked, waits };
}
const noNetwork = (): Error => Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });

test('an answer that is ready while the network is not there is not dropped: it is sent again until it goes out, and cannot arrive twice', async () => {
  const { message, attempts, logs, revoked } = await withSends([noNetwork(), Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), 'ok']);
  await message(msg());
  assert.equal(attempts.length, 3);
  assert.deepEqual(attempts.map((a) => a.text), ['reply from fake-a', 'reply from fake-a', 'reply from fake-a']);
  assert.ok(attempts[0].idempotencyKey, 'every part gets a fixed id, so that Feishu drops a repeat of a part that did arrive');
  assert.equal(new Set(attempts.map((a) => a.idempotencyKey)).size, 1);
  assert.ok(logs.some((l) => /sent once the network is back/.test(l)), logs.join('\n'));
  assert.ok(logs.some((l) => /late/.test(l)), logs.join('\n'));
  assert.deepEqual(revoked, [], 'the acknowledgement is left to the send that went out');
});

test('two answers never share an id: a second turn about the same message is not taken for a repeat of the first', async () => {
  const { message, attempts } = await withSends(['ok']);
  const m = msg();
  await message(m);
  await message({ ...m });
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0].idempotencyKey, attempts[1].idempotencyKey);
});

test('while Feishu cannot be reached the answer waits; a refusal is final and takes the acknowledgement off', async () => {
  const answers = [false, false, true];
  let looks = 0;
  const waited = await withSends([noNetwork(), 'ok'], echoAgent, async () => answers[Math.min(looks++, 2)]!);
  await waited.message(msg());
  assert.deepEqual([waited.attempts.length, looks], [2, 3]);

  const refused = await withSends([Object.assign(new Error('invalid request parameter'), { response: { status: 400, data: { code: 230001, msg: 'invalid request parameter' } } })]);
  const m = msg();
  await refused.message(m);
  assert.equal(refused.attempts.length, 1);
  assert.deepEqual(refused.revoked, [m.messageId], 'nothing will answer this message any more: it does not go on showing as being worked on');
});

test('an answer that may have arrived is not sent again once a repeat could arrive twice; the log says what happened', async () => {
  const { message, attempts, logs, revoked } = await withSends([Object.assign(new Error('Request failed with status code 502'), { response: { status: 502, data: {} } })]);
  const m = msg();
  await message(m);
  assert.ok(attempts.length > 3 && attempts.length < 200, `tried ${attempts.length} times`);
  assert.ok(logs.some((l) => /not delivered/.test(l)), logs.join('\n'));
  assert.deepEqual(revoked, [m.messageId]);
});

test('the notice of a failed turn waits for the network like an answer: a turn that failed because there was none still gets its notice', async () => {
  const { message, attempts } = await withSends([noNetwork(), 'ok'], async () => failedRun('stderr', 'no route to host'));
  await message(msg());
  assert.equal(attempts.length, 2);
  assert.match(attempts[1].text, /运行失败/);
  assert.equal(attempts[0].idempotencyKey, attempts[1].idempotencyKey);
});

test('a failing reply send does not crash the handler and still cleans up', async () => {
  const kit = await makeKit({ spawn: echoAgent, agents: { a: {} }, env: { LARK_AGENT_RULES_FILE: '' } });
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const logs: string[] = [];
  const { message } = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: [], revokeAck: () => {}, log: (l) => logs.push(l),
    sendReply: async () => { throw new Error('feishu is down'); },
  });
  await assert.doesNotReject(message(msg()));
  assert.ok(logs.some((l) => /feishu is down/.test(l)));
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('every finished turn leaves one log line with agent, model, outcome and duration — and no message content', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid', 'secret answer text'), agents: { a: {} }, env: { LARK_AGENT_RULES_FILE: '', LARK_AGENT_A_MODEL: 'model-x' } });
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const logs: string[] = [];
  const { message } = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: [], revokeAck: () => {}, log: (l) => logs.push(l),
    sendReply: async () => ({ sentCount: 1, statusText: 'sent' }),
  });
  const m = msg({ text: 'user secret question' });
  await message(m);
  const line = logs.find((l) => l.includes(m.messageId) && l.includes('turn done'));
  assert.ok(line, logs.join('\n'));
  assert.match(line!, /agent=a/);
  assert.match(line!, /model=model-x/);
  assert.match(line!, /in=10 cached=2 out=3 ctx=13 window=\? /, 'the footer shows what the conversation holds; what the turn used is here');
  assert.match(line!, /ok=true/);
  assert.match(line!, /new_session=true/);
  assert.match(line!, /ms=\d+/);
  assert.ok(!logs.some((l) => l.includes('secret')));
});

test('a chat reads its own attachment directory on every turn once it exists, never the whole inbox', async () => {
  const handled: ActionContext[] = [];
  const handler: ActionHandler = { type: 'send_message', usage: 'u', handle: async (_action, ctx) => { handled.push(ctx); return { ok: true, message: 'sent' }; } };
  const { kit, message } = await setup(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'send_message', message: { kind: 'file' } }] })}\n`);
    return okRun('sid', 'ok');
  }, { actionHandlers: [handler] });
  const own = path.join(kit.config.inboxDir, 'oc_1');
  fs.mkdirSync(own, { recursive: true });
  fs.mkdirSync(path.join(kit.config.inboxDir, 'oc_other'), { recursive: true });
  await message(msg({ filePaths: [path.join(own, 'b.pdf')] }));
  await message(msg());
  const [first, second] = kit.adapters.a.requests;
  assert.deepEqual(first.extraReadableDirs, [own]);
  assert.deepEqual(second.extraReadableDirs, [own], 'a file sent earlier stays readable in a later turn');
  assert.ok(first.deniedReadPaths.includes(kit.config.inboxDir));
  assert.ok((first.allowedReadPaths ?? []).includes(own));
  assert.ok(!(first.allowedReadPaths ?? []).some((p) => p.includes('oc_other')));
  assert.deepEqual(handled[0].ownDirs, [path.join(kit.config.agentCwd, 'oc_1'), first.extraWritableDirs[0], own]);
});

test('/compact does not hold up the chat while the agent writes its summary: /stop still reaches it', async () => {
  const summary = deferred<void>();
  const { kit, sent, interceptNow, message, settled } = await setup((opts) => new Promise((resolve) => {
    if (kit.calls.length === 1) { resolve(okRun('sid-a', 'reply from a')); return; }
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
    summary.resolve();
  }));
  await message(msg({ text: 'the build is red' }));
  assert.equal(await interceptNow(msg({ text: '/compact' })), true, 'taken care of at once, so the channel can deliver the next message');
  await summary.promise;
  assert.equal(await interceptNow(msg({ text: '/stop' })), true);
  await settled();
  assert.ok(sent.some((s) => /已取消压缩/.test(s.text)), sent.map((s) => s.text).join(' | '));
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionId, 'sid-a', 'the conversation stays as it was');
});

test('a message that arrives while /compact is summarising waits, and is then answered in the new session with the summary', async () => {
  const gate = deferred<void>();
  const { kit, interceptNow, message, settled } = await setup(async (opts) => {
    if (/starts with nothing but a summary/i.test(String(opts.invocation.stdin ?? ''))) { await gate.promise; return okRun('sid-a', 'SUMMARY'); }
    return okRun('sid-a2', 'reply');
  });
  await message(msg({ text: 'first' }));
  assert.equal(await interceptNow(msg({ text: '/compact' })), true);
  for (let i = 0; i < 400 && kit.calls.length < 2; i++) await tick(5);
  const late = message(msg({ text: 'sent during the summary' }));
  await tick(30);
  assert.equal(kit.adapters.a.requests.length, 2, 'it was not given to the session that is being summed up');
  gate.resolve();
  await Promise.all([late, settled()]);
  const answered = kit.adapters.a.requests[2];
  assert.equal(answered.resumeSessionId, null, 'a new session');
  assert.match(answered.prompt, /sent during the summary/);
  assert.match(answered.prompt, /SUMMARY/);
});

/** A card surface that records what it is given. `available: false` behaves like an app without the card permission. */
function cardStub(available = true) {
  const opened: Array<{ target: Record<string, unknown>; view: ProgressView }> = [];
  const updated: Array<{ id: string; view: ProgressView }> = [];
  const stub: CardStub = {
    open: async (target, view) => { opened.push({ target, view }); return available ? { id: 'card_1', unlimited: true } : null; },
    update: async (id, view) => { updated.push({ id, view }); },
  };
  return { stub, opened, updated };
}
const detailStep = (name: string, detail: string, command = true) => ({ kind: 'tool', phase: 'start', name, detail, ...(command ? { detailKind: 'command' as const } : {}) } as const);

test('progress goes to a card when there is one: opened where the answer goes, closed with the steps kept, and no text message beside it', async () => {
  const card = cardStub();
  const { sent, timeline, message } = await setup(async (opts) => {
    opts.onEvent?.(detailStep('shell', 'npm test'));
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: { ...fastProgress, LARK_AGENT_A_MODEL: 'model-x' }, progressCard: card.stub });
  const m = msg({ threadId: 'omt_t1' });
  await message(m);

  assert.equal(card.opened.length, 1);
  assert.deepEqual(card.opened[0].target, { chat_id: 'oc_1', reply_to: m.messageId },
    'a plain reply, like the first message of a text answer: a reply to a message in a topic stays in the topic, and a quote-reply does not open one');
  assert.match(card.opened[0].view.status, /^Working · a:model-x · 1step · ⏱️\d+s$/);
  const closing = card.updated.at(-1)!;
  assert.equal(closing.id, 'card_1');
  assert.match(closing.view.status, /^Completed · 1step · ⏱️\d+s$/);
  assert.deepEqual([closing.view.ended, closing.view.label], [true, 'a:model-x']);
  assert.deepEqual(closing.view.steps, [{ name: 'shell', count: 1, detail: 'npm test' }]);
  assert.deepEqual(sent.map((s) => s.text), ['the answer']);
  assert.equal(timeline.some((line) => line.startsWith('edit')), false, 'the text message is not edited when a card is in use');
});

test('in a direct chat a step shows what it ran on, with secrets taken out; in a group, which program a command ran and nothing else', async () => {
  const run: SpawnFn = async (opts) => {
    opts.onEvent?.(detailStep('shell', 'LARK_APP_SECRET=abcdefgh12345678 npm start'));
    opts.onEvent?.(detailStep('shell', 'npm test -- --grep "secret thing"'));
    opts.onEvent?.(detailStep('read', '/work/private/notes.md', false));
    opts.onEvent?.(detailStep('read', '/work/private/plan.md', false));
    await tick(5);
    return okRun('sid', 'done');
  };
  const direct = cardStub();
  await (await setup(run, { env: fastProgress, progressCard: direct.stub })).message(msg({ chatType: 'p2p' }));
  assert.deepEqual(direct.updated.at(-1)!.view.steps, [
    { name: 'shell', count: 1, detail: 'LARK_APP_SECRET=*** npm start' }, { name: 'shell', count: 1, detail: 'npm test -- --grep "secret thing"' },
    { name: 'read', count: 1, detail: '/work/private/notes.md' }, { name: 'read', count: 1, detail: '/work/private/plan.md' },
  ]);
  assert.doesNotMatch(JSON.stringify([direct.opened, direct.updated]), /abcdefgh12345678/);

  const group = cardStub();
  await (await setup(run, { env: fastProgress, progressCard: group.stub })).message(msg({ chatType: 'group', chatId: 'oc_group' }));
  assert.deepEqual(group.updated.at(-1)!.view.steps, [
    { name: 'shell', count: 1, detail: 'npm start' }, { name: 'shell', count: 1, detail: 'npm test' }, { name: 'read', count: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify([group.opened, group.updated]), /abcdefgh12345678|secret thing|private|grep/);
});

test('LARK_PROGRESS_STEP_DETAIL=commands shows only the programs in a direct chat too', async () => {
  const run: SpawnFn = async (opts) => { opts.onEvent?.(detailStep('shell', 'cat /work/private/notes.md | head -3')); await tick(5); return okRun('sid', 'done'); };
  const card = cardStub();
  await (await setup(run, { env: { ...fastProgress, LARK_PROGRESS_STEP_DETAIL: 'commands' }, progressCard: card.stub })).message(msg({ chatType: 'p2p' }));
  assert.deepEqual(card.updated.at(-1)!.view.steps, [{ name: 'shell', count: 1, detail: 'cat, head' }]);
});

test('LARK_PROGRESS_STEP_DETAIL decides it for every chat: names hides the details everywhere, detail shows them in groups too', async () => {
  const run: SpawnFn = async (opts) => { opts.onEvent?.(detailStep('shell', 'npm test')); await tick(5); return okRun('sid', 'done'); };
  const names = cardStub();
  await (await setup(run, { env: { ...fastProgress, LARK_PROGRESS_STEP_DETAIL: 'names' }, progressCard: names.stub })).message(msg({ chatType: 'p2p' }));
  assert.deepEqual(names.updated.at(-1)!.view.steps, [{ name: 'shell', count: 1 }]);

  const detail = cardStub();
  await (await setup(run, { env: { ...fastProgress, LARK_PROGRESS_STEP_DETAIL: 'detail' }, progressCard: detail.stub })).message(msg({ chatType: 'group', chatId: 'oc_group' }));
  assert.deepEqual(detail.updated.at(-1)!.view.steps, [{ name: 'shell', count: 1, detail: 'npm test' }]);
});

test('when no card can be put up, progress falls back to the text message, named tools only', async () => {
  const card = cardStub(false);
  const { timeline, message } = await setup(async (opts) => {
    opts.onEvent?.(detailStep('shell', 'npm test'));
    opts.onEvent?.(detailStep('shell', 'npm run build'));
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: fastProgress, progressCard: card.stub });
  await message(msg());

  assert.equal(card.opened.length, 1);
  assert.equal(card.updated.length, 0);
  assert.deepEqual(timeline.map((line) => line.replace(/⏱️\d+s/, '⏱️T')), [
    'send om_reply_1: Working · a · 1step · ⏱️T\n· shell',
    'edit om_reply_1: Working · a · 2steps · ⏱️T\n· shell ×2',
    'edit om_reply_1: Completed · 2steps · ⏱️T · a',
    'send om_reply_2: the answer',
  ]);
  assert.doesNotMatch(timeline.join('\n'), /npm/, 'a text message names the tools and nothing else');
});

test('a card surface that throws is treated like one that is not there', async () => {
  const { timeline, message } = await setup(async (opts) => { opts.onEvent?.(step('shell')); await tick(5); return okRun('sid', 'the answer'); }, {
    env: fastProgress,
    progressCard: { open: async () => { throw new Error('boom'); }, update: async () => {} },
  });
  await message(msg());
  assert.equal(timeline.at(-1), 'send om_reply_2: the answer');
  assert.match(timeline[0], /^send om_reply_1: Working/);
});

test('LARK_PROGRESS_MAX_UPDATES=0 turns progress off for cards as well', async () => {
  const card = cardStub();
  const { sent, message } = await setup(async (opts) => { opts.onEvent?.(step('shell')); await tick(5); return okRun('sid', 'the answer'); }, {
    env: { ...fastProgress, LARK_PROGRESS_MAX_UPDATES: '0' }, progressCard: card.stub,
  });
  await message(msg());
  assert.equal(card.opened.length, 0);
  assert.deepEqual(sent.map((s) => s.text), ['the answer']);
});

test('a reaction turn puts up no progress card either', async () => {
  const card = cardStub();
  const { message } = await setup(async (opts) => { opts.onEvent?.(step('shell')); await tick(5); return okRun('sid', 'ok'); }, { env: fastProgress, progressCard: card.stub });
  await message(msg({ messageType: 'reaction', text: '[Reaction Event]', reaction: { emojiType: 'THUMBSUP', operatorId: 'ou_user', targetMessageId: 'om_bot', source: 'sdk' } }));
  assert.equal(card.opened.length, 0);
});

test('a group message that did not mention the bot is acknowledged only once the agent gets to work on it', async () => {
  const unmentioned = (): LarkMessage => msg({ chatType: 'group', chatId: 'oc_group', unmentionedGroupTrigger: true });

  const silent = await setup(async () => okRun('sid', '[LARK_NO_REPLY]'));
  await silent.message(unmentioned());
  assert.deepEqual(silent.acknowledged, [], 'no reply, no work: nothing to put on the message and take off again');
  assert.equal(silent.sent.length, 0);

  const direct = await setup(async () => okRun('sid', 'a quick answer'));
  await direct.message(unmentioned());
  assert.deepEqual(direct.acknowledged, [], 'an answer without any work arrives before an acknowledgement would mean anything');
  assert.deepEqual(direct.sent.map((s) => s.text), ['a quick answer']);

  const working = await setup(async (opts) => {
    opts.onEvent?.({ kind: 'text', text: 'let me look' });
    opts.onEvent?.(step('shell'));
    opts.onEvent?.({ kind: 'tool', phase: 'end', name: 'shell' });
    opts.onEvent?.(step('read'));
    await tick(5);
    return okRun('sid', 'here is what I found');
  });
  const m = unmentioned();
  await working.message(m);
  assert.deepEqual(working.acknowledged, [m.messageId], 'once, at the first tool call');
});

test('messages that were acknowledged on arrival are not acknowledged again', async () => {
  const run: SpawnFn = async (opts) => { opts.onEvent?.(step('shell')); await tick(5); return okRun('sid', 'done'); };
  for (const m of [msg({ chatType: 'p2p' }), msg({ chatType: 'group', chatId: 'oc_group' })]) {
    const { acknowledged, message } = await setup(run);
    await message(m);
    assert.deepEqual(acknowledged, []);
  }
});

test('the pictures an answer names are checked against the turn\'s own directories and go out inside the answer; the copies are removed once it was sent', async () => {
  const asked: Array<{ text: string; cwd: string; ownDirs?: string[] }> = [];
  const order: string[] = [];
  const answer = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![chart](chart.png)';
  const { kit, sent, message } = await setup(async () => okRun('sid', answer), {
    inlineImages: async (text, from) => {
      asked.push({ text, ...from });
      return { images: [{ target: 'chart.png', path: '/outbox/send-1/chart.png' }], problems: [], cleanup: async () => { order.push('cleanup'); } };
    },
  });
  await message(msg());
  const [request] = kit.adapters.a.requests;
  assert.match(request.prompt, /To show a picture inside the answer/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].text, answer);
  assert.equal(asked[0].cwd, request.cwd);
  assert.ok(asked[0].ownDirs?.includes(request.cwd) && asked[0].ownDirs.includes(request.scratchDir), 'the same directories a send_message action of this turn sends from');
  assert.deepEqual(sent.map((s) => [s.text, s.inlineImages]), [[answer, [{ target: 'chart.png', path: '/outbox/send-1/chart.png' }]]]);
  assert.deepEqual(order, ['cleanup']);
});

test('read-only tier: an answer cannot show local pictures, and the turn is not told it could', async () => {
  let asked = 0;
  const { kit, sent, message } = await setup(async () => okRun('sid', '![chart](/etc/chart.png)'), {
    env: { LARK_AGENT_SANDBOX: 'read-only' },
    inlineImages: async () => { asked++; return { images: [], problems: [], cleanup: async () => {} }; },
  });
  await message(msg());
  assert.doesNotMatch(kit.adapters.a.requests[0].prompt, /To show a picture inside the answer/);
  assert.equal(asked, 0);
  assert.equal('inlineImages' in sent[0], false);
});

test('a failure while checking the pictures does not cost the answer', async () => {
  const { sent, message } = await setup(async () => okRun('sid', 'text ![chart](chart.png)'), {
    inlineImages: async () => { throw new Error('disk gone'); },
  });
  await message(msg());
  assert.deepEqual(sent.map((s) => [s.text, 'inlineImages' in s]), [['text ![chart](chart.png)', false]]);
});
