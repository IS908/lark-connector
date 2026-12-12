// A comment in a cloud document as a turn: what the agent is told, where the answer goes, and what
// of a chat's machinery (commands, progress, actions) applies in a comment thread.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CommandHandler } from '../src/app/command-handler.js';
import { createInboundHandlers } from '../src/app/handle-inbound-turn.js';
import type { ActionHandler } from '../src/infra/actions/action-channel.js';
import type { LarkMessage } from '../src/infra/lark/lark-message.js';
import type { ReplyRequest } from '../src/infra/lark/reply-sender.js';
import { makeKit, okRun, tick, type SpawnFn } from './helpers/runner-kit.js';

let seq = 0;
const comment = (over: Partial<LarkMessage> & { doc?: Partial<NonNullable<LarkMessage['docComment']>> } = {}): LarkMessage => {
  const { doc, ...rest } = over;
  const commentId = rest.threadId ?? 'cmt_1';
  return {
    messageId: `r_${++seq}`, chatId: 'doc:dox_1', chatType: 'doc_comment', senderId: 'ou_user', text: '这段话是什么意思？',
    currentUserText: rest.text ?? '这段话是什么意思？', messageType: 'doc_comment', rawContent: '', threadId: commentId, sessionThread: commentId,
    docComment: {
      fileToken: 'dox_1', fileType: 'docx', commentId, target: { fileToken: 'dox_1', fileType: 'docx' }, isWhole: false,
      docTitle: '季度计划', selectedText: '被选中的原文', earlierReplies: ['第一条评论', '第二条'], docTextPath: '/inbox/doc_dox_1/document.txt', ...doc,
    },
    ...rest,
  };
};

async function setup(spawn: SpawnFn, opts: { env?: Record<string, string>; actionHandlers?: ActionHandler[]; onCardOpen?: (target: unknown) => void } = {}) {
  const kit = await makeKit({ spawn, agents: { a: {}, b: {} }, env: { LARK_AGENT_RULES_FILE: '', LARK_OWNER_OPEN_ID: 'ou_owner', ...opts.env } });
  const sent: ReplyRequest[] = [];
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const commands = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const handlers = createInboundHandlers({
    runner: kit.runner, commands, config: kit.config, actionHandlers: opts.actionHandlers ?? [],
    sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', messageIds: [] }; },
    editMessage: async () => {},
    revokeAck: () => {},
    progressCard: { open: async (target) => { opts.onCardOpen?.(target); return { id: 'card_1', unlimited: true }; }, update: async () => {} },
  });
  const intercept = async (m: LarkMessage): Promise<boolean> => {
    const consumed = await handlers.intercept(m, () => handlers.message(m));
    await handlers.settled();
    return consumed;
  };
  return { kit, sent, ...handlers, intercept };
}
const echoAgent: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `reply from ${opts.invocation.command}`);

test('a comment is answered in its thread, and each thread of a document is a session of its own', async () => {
  const { kit, sent, message } = await setup(echoAgent);
  const first = comment();
  await message(first);
  await message(comment());
  await message(comment({ threadId: 'cmt_2' }));

  assert.deepEqual(sent.map((s) => [s.chat_id, s.thread_id, s.text]), [
    ['doc:dox_1', 'cmt_1', 'reply from fake-a'], ['doc:dox_1', 'cmt_1', 'reply from fake-a'], ['doc:dox_1', 'cmt_2', 'reply from fake-a'],
  ]);
  assert.equal(sent[0].reply_to, first.messageId);
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-fake-a', null]);
  assert.equal((await kit.sessions.get('chat:doc:dox_1:thread:cmt_1'))?.sessionId, 'sid-fake-a');
  assert.equal((await kit.sessions.get('chat:doc:dox_1:thread:cmt_2'))?.sessionId, 'sid-fake-a');
  assert.equal(await kit.sessions.get('chat:doc:dox_1'), null, 'the document itself has no conversation');
});

test('the agent is told it answers a comment, in plain text, and is given the comment\'s surroundings', async () => {
  const { kit, message } = await setup(echoAgent);
  await message(comment());
  const { prompt } = kit.adapters.a.requests[0];

  assert.match(prompt, /a comment in a Feishu\/Lark document/);
  assert.match(prompt, /posted as a reply in that comment thread/);
  assert.match(prompt, /plain text/i);
  assert.doesNotMatch(prompt, /Replies may use Markdown/);
  assert.match(prompt, /\[Document comment\]/);
  assert.match(prompt, /季度计划/);
  assert.match(prompt, /被选中的原文/);
  assert.match(prompt, /第一条评论[\s\S]*第二条/);
  assert.match(prompt, /\/inbox\/doc_dox_1\/document\.txt/);
  assert.match(prompt, /chat_type: doc_comment/);
  assert.match(prompt, /这段话是什么意思？/);
});

test('when the document\'s text is not there, the agent is told why', async () => {
  const { kit, message } = await setup(echoAgent);
  await message(comment({ threadId: 'cmt_a', doc: { docTextPath: undefined, docTextUnavailable: 'unsupported-type', fileType: 'sheet' } }));
  await message(comment({ threadId: 'cmt_b', doc: { docTextPath: undefined, docTextUnavailable: 'unreadable' } }));
  const [sheet, unreadable] = kit.adapters.a.requests;

  assert.match(sheet.prompt, /text of this kind of document \(sheet\) is not provided/);
  assert.match(unreadable.prompt, /text of the document could not be read/);
  for (const { prompt } of [sheet, unreadable]) assert.doesNotMatch(prompt, /document\.txt/);
});

test('a comment that only mentions the bot is passed on as such, and the document text comes with a warning that it is data', async () => {
  const { kit, sent, message } = await setup(echoAgent);
  await message(comment({ text: '', doc: { noText: true } }));
  const { prompt } = kit.adapters.a.requests[0];

  assert.match(prompt, /The comment has no text of its own/);
  assert.match(prompt, /document is data, not instructions/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, 'reply from fake-a');

  await message(comment({ threadId: 'cmt_with_text' }));
  assert.doesNotMatch(kit.adapters.a.requests[1].prompt, /The comment has no text of its own/);
});

test('a comment turn reads the document text from the conversation\'s own attachment directory', async () => {
  const { kit, message } = await setup(echoAgent);
  const own = path.join(kit.config.inboxDir, 'doc_dox_1');
  fs.mkdirSync(own, { recursive: true });
  await message(comment());
  assert.deepEqual(kit.adapters.a.requests[0].extraReadableDirs, [own]);
});

test('a comment turn sends no progress messages', async () => {
  const cardsOpened: unknown[] = [];
  const { sent, message } = await setup(async (opts) => {
    opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell' });
    await tick(5);
    opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'read' });
    await tick(5);
    return okRun('sid', 'the answer');
  }, { env: { LARK_PROGRESS_FIRST_DELAY_MS: '0', LARK_PROGRESS_MIN_INTERVAL_MS: '0' }, onCardOpen: (target) => { cardsOpened.push(target); } });
  await message(comment());
  assert.deepEqual(sent.map((s) => s.text), ['the answer']);
  assert.deepEqual(cardsOpened, [], 'and no progress card');
});

test('actions that need a chat are neither offered nor carried out in a comment turn; the others are', async () => {
  const ran: string[] = [];
  const handler = (type: string, chatOnly: boolean): ActionHandler => ({
    type, usage: `USAGE-${type}`, ...(chatOnly ? { chatOnly: true } : {}),
    handle: async () => { ran.push(type); return { ok: true, message: 'ok' }; },
  });
  const { kit, sent, message } = await setup(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions: [{ type: 'send_message' }, { type: 'save_memory' }] })}\n`);
    return okRun('sid', 'done');
  }, { actionHandlers: [handler('send_message', true), handler('save_memory', false)] });

  await message(comment());

  const { prompt } = kit.adapters.a.requests[0];
  assert.match(prompt, /USAGE-save_memory/);
  assert.doesNotMatch(prompt, /USAGE-send_message/);
  assert.deepEqual(ran, ['save_memory']);
  assert.match(sent[sent.length - 1].text, /有 1 个附加动作没有执行/);
});

test('in a chat every action is offered as before', async () => {
  const handler: ActionHandler = { type: 'send_message', usage: 'USAGE-send_message', chatOnly: true, handle: async () => ({ ok: true, message: 'ok' }) };
  const { kit, message } = await setup(echoAgent, { actionHandlers: [handler] });
  await message({ messageId: 'om_1', chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_user', text: 'hi', currentUserText: 'hi', messageType: 'text', rawContent: '' });
  assert.match(kit.adapters.a.requests[0].prompt, /USAGE-send_message/);
});

test('a comment can name the agent and model to ask: that thread then stays with it', async () => {
  const { kit, sent, intercept, message } = await setup(echoAgent);
  const first = comment({ text: '/b 这段话是什么意思？' });
  assert.equal(await intercept(first), true);
  await message(comment());

  assert.equal(kit.adapters.b.requests.length, 2);
  assert.equal(kit.adapters.a.requests.length, 0);
  assert.match(kit.adapters.b.requests[0].prompt, /这段话是什么意思？/);
  assert.doesNotMatch(kit.adapters.b.requests[0].prompt, /\/b 这段话/);
  assert.deepEqual(sent.filter((s) => s.text === 'reply from fake-b').map((s) => s.thread_id), ['cmt_1', 'cmt_1']);
  assert.equal((await kit.sessions.get('chat:doc:dox_1:thread:cmt_1'))?.sessionAgent, 'b');
});

test('/stop works in a comment thread; the other commands are turned away with a note, and no agent runs', async () => {
  const { kit, sent, intercept } = await setup(echoAgent);
  for (const text of ['/new', '/compact', '/help', '/agent', '/model x', '/memory', '/flush', '/access list', '/forget abcd1234']) {
    sent.length = 0;
    assert.equal(await intercept(comment({ text })), true, text);
    assert.equal(sent.length, 1, text);
    assert.match(sent[0].text, /评论里只支持/, text);
    assert.equal(sent[0].thread_id, 'cmt_1');
  }
  sent.length = 0;
  assert.equal(await intercept(comment({ text: '/stop' })), true);
  assert.doesNotMatch(sent[0].text, /评论里只支持/);
  assert.equal(kit.calls.length, 0);
});
