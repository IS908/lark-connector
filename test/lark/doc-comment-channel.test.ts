// A comment in a cloud document that mentions the bot, as the channel sees it: who gets through,
// what the rest of the connector is handed, and where an answer goes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { CommentEvent, CommentReply } from '@larksuite/channel';
import { appConfig } from '../../src/config.js';
import { LarkChannel } from '../../src/infra/lark/channel.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { accessControlStore } from '../../src/infra/lark/runtime-access-control.js';

const BOT = 'ou_bot';

const reply = (id: string, text: string): CommentReply => ({
  reply_id: id, content: { elements: [{ type: 'person', person: { user_id: BOT } }, { type: 'text_run', text_run: { text } }] },
});

const event = (over: Partial<CommentEvent> = {}): CommentEvent => ({
  fileToken: 'dox_1', fileType: 'docx', commentId: 'cmt_1', operator: { openId: 'ou_alice' }, mentionedBot: true, timestamp: Date.now(), ...over,
});

interface Fake {
  channel: LarkChannel;
  comments: {
    resolveTarget: (fileToken: string, fileType: string) => Promise<{ fileToken: string; fileType: string } | null>;
    fetch: (target: unknown, commentId: string) => Promise<unknown>;
    reply: (target: { fileToken: string }, commentId: string, text: string, opts?: { topLevel?: boolean }) => Promise<void>;
    addReaction: (target: unknown, replyId: string, emoji?: string) => Promise<boolean>;
  };
  sdk: { comments: Fake['comments'] };
  handled: LarkMessage[];
  replies: Array<{ fileToken: string; commentId: string; text: string; topLevel: boolean }>;
  reactions: Array<{ replyId: string; emoji?: string }>;
}

function setup(hooks: ConstructorParameters<typeof LarkChannel>[0] = {}, over: { isWhole?: boolean; replies?: CommentReply[] | null } = {}): Fake {
  const channel = new LarkChannel(hooks);
  channel.setBotOpenId(BOT);
  const client = channel.getClient() as any;
  client.drive.v1.meta.batchQuery = async () => ({ data: { metas: [{ title: '季度计划' }] } });
  client.docx.v1.document.rawContent = async () => ({ data: { content: '文档的正文' } });
  client.contact.v3.user.get = async () => ({ data: { user: { name: 'Alice' } } });
  const handled: LarkMessage[] = [];
  const replies: Fake['replies'] = [];
  const reactions: Fake['reactions'] = [];
  channel.setMessageHandler(async (message) => { handled.push(message); });
  const comments: Fake['comments'] = {
    resolveTarget: async (fileToken, fileType) => ({ fileToken, fileType }),
    fetch: async (_target, commentId) => (over.replies === null
      ? null
      : { commentId, replies: over.replies ?? [reply('r_1', ' 这段话是什么意思？')], quote: '被选中的原文', isWhole: over.isWhole ?? false }),
    reply: async (target, commentId, text, opts) => { replies.push({ fileToken: target.fileToken, commentId, text, topLevel: opts?.topLevel === true }); },
    addReaction: async (_target, replyId, emoji) => { reactions.push({ replyId, emoji }); return true; },
  };
  return { channel, comments, sdk: { comments }, handled, replies, reactions };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(predicate(), true, 'condition not reached in time');
}
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 30));

test('a comment that mentions the bot reaches the message handler as its own conversation, recorded and enriched like a chat message', async () => {
  const order: string[] = [];
  const fake = setup({
    onUserMessageRecorded: (message) => { order.push(`recorded:${message.text}`); },
    enrichMessage: async (message) => { order.push('enrich'); return { ...message, memory: { full: 'm', deduped: 'm' } }; },
    resolveSessionThread: async () => { order.push('job-lookup'); return 'om_some_report'; },
  });

  await fake.channel.handleSdkCommentEvent(event(), fake.sdk as any);
  await until(() => fake.handled.length === 1);

  const [message] = fake.handled;
  assert.deepEqual(
    [message!.chatId, message!.chatType, message!.threadId, message!.sessionThread, message!.text, message!.senderId],
    ['doc:dox_1', 'doc_comment', 'cmt_1', 'cmt_1', '这段话是什么意思？', 'ou_alice'],
  );
  assert.equal(message!.docComment?.docTitle, '季度计划');
  assert.equal(message!.docComment?.selectedText, '被选中的原文');
  assert.deepEqual(message!.memory, { full: 'm', deduped: 'm' });
  assert.deepEqual(order, ['recorded:这段话是什么意思？', 'enrich'], 'a comment is never looked up as a reply under a task report');
});

test('the text of the document is kept in the conversation\'s own attachment directory, readable by the owner only', async () => {
  const fake = setup();
  await fake.channel.handleSdkCommentEvent(event({ fileToken: 'dox_text' }), fake.sdk as any);
  await until(() => fake.handled.length === 1);

  const file = fake.handled[0]!.docComment!.docTextPath!;
  assert.equal(file, path.join(appConfig.inboxDir, 'doc_dox_text', 'document.txt'));
  assert.equal(fs.readFileSync(file, 'utf8'), '文档的正文');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('the comment is acknowledged with the configured reaction; an empty setting turns that off', async () => {
  const fake = setup();
  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_ack', replyId: 'r_1' }), fake.sdk as any);
  await until(() => fake.handled.length === 1);
  await settle();
  assert.deepEqual(fake.reactions, [{ replyId: 'r_1', emoji: appConfig.docCommentAckEmoji }]);
  assert.equal(appConfig.docCommentAckEmoji, 'THUMBSUP');

  const saved = appConfig.docCommentAckEmoji;
  (appConfig as { docCommentAckEmoji: string }).docCommentAckEmoji = '';
  try {
    const quiet = setup();
    await quiet.channel.handleSdkCommentEvent(event({ commentId: 'cmt_quiet' }), quiet.sdk as any);
    await until(() => quiet.handled.length === 1);
    await settle();
    assert.deepEqual(quiet.reactions, []);
  } finally {
    (appConfig as { docCommentAckEmoji: string }).docCommentAckEmoji = saved;
  }
});

test('a comment that does not mention the bot, is the bot\'s own, or comes from someone not on the list is dropped unread', async () => {
  const fake = setup();
  let fetched = 0;
  const fetch = fake.comments.fetch;
  fake.comments.fetch = async (...args) => { fetched += 1; return fetch(...args); };

  await fake.channel.handleSdkCommentEvent(event({ mentionedBot: false }), fake.sdk as any);
  await fake.channel.handleSdkCommentEvent(event({ operator: { openId: BOT } }), fake.sdk as any);
  accessControlStore.replaceForTest({ allowed_user_ids: ['ou_someone_else'] });
  try {
    await fake.channel.handleSdkCommentEvent(event(), fake.sdk as any);
    await settle();
    assert.deepEqual([fake.handled.length, fetched, fake.replies.length, fake.reactions.length], [0, 0, 0, 0]);

    accessControlStore.replaceForTest({ allowed_user_ids: ['ou_alice'] });
    await fake.channel.handleSdkCommentEvent(event(), fake.sdk as any);
    await until(() => fake.handled.length === 1);
  } finally {
    accessControlStore.replaceForTest({});
  }
});

test('a command in a comment is offered to the interceptor before anything is queued', async () => {
  const seen: string[] = [];
  const fake = setup({
    interceptBeforeQueue: async (message) => { seen.push(message.text); return message.text === '/stop'; },
  });

  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_stop' }), { comments: { ...fake.comments, fetch: async (_t: unknown, commentId: string) => ({ commentId, replies: [reply('r_1', '/stop')], isWhole: false }) } } as any);
  await settle();
  assert.deepEqual(seen, ['/stop']);
  assert.equal(fake.handled.length, 0, 'a consumed comment never reaches the agent');

  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_plain' }), fake.sdk as any);
  await until(() => fake.handled.length === 1);
});

test('an answer for a comment conversation is posted in that thread; for a whole-document comment, beside it', async () => {
  const fake = setup();
  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_thread' }), fake.sdk as any);
  await until(() => fake.handled.length === 1);
  const result = await fake.channel.replyToDocComment({ chat_id: 'doc:dox_1', thread_id: 'cmt_thread', text: '答复' });
  assert.deepEqual([result.isError, result.sentCount], [undefined, 1]);
  assert.deepEqual(fake.replies, [{ fileToken: 'dox_1', commentId: 'cmt_thread', text: '答复', topLevel: false }]);

  const whole = setup({}, { isWhole: true });
  await whole.channel.handleSdkCommentEvent(event({ commentId: 'cmt_whole' }), whole.sdk as any);
  await until(() => whole.handled.length === 1);
  await whole.channel.replyToDocComment({ chat_id: 'doc:dox_1', thread_id: 'cmt_whole', text: '答复' });
  assert.deepEqual(whole.replies, [{ fileToken: 'dox_1', commentId: 'cmt_whole', text: '答复', topLevel: true }]);
});

test('an answer for a comment thread the channel has not seen is an error, not a guess', async () => {
  const fake = setup();
  const result = await fake.channel.replyToDocComment({ chat_id: 'doc:dox_unknown', thread_id: 'cmt_unknown', text: '答复' });
  assert.equal(result.isError, true);
  assert.deepEqual(fake.replies, []);
});

test('a comment that cannot be read gets a short note in its thread instead of silence', async () => {
  const fake = setup({}, { replies: null });
  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_unreadable' }), fake.sdk as any);
  await settle();
  assert.equal(fake.handled.length, 0);
  assert.equal(fake.replies.length, 1);
  assert.match(fake.replies[0]!.text, /读不到这条评论/);
  assert.match(fake.replies[0]!.text, /权限/);
});

test('a reply the thread did not return gets a note that asks to try again, not one about permissions', async () => {
  const fake = setup();
  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_missing', replyId: 'r_not_there' }), fake.sdk as any);
  await settle();
  assert.equal(fake.handled.length, 0);
  assert.equal(fake.replies.length, 1);
  assert.match(fake.replies[0]!.text, /没有找到/);
  assert.doesNotMatch(fake.replies[0]!.text, /权限/);
});

test('a comment that only mentions the bot reaches the agent instead of being answered with a note', async () => {
  const fake = setup({}, { replies: [{ reply_id: 'r_1', content: { elements: [{ type: 'person', person: { user_id: BOT } }] } }] });
  await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_mention_only' }), fake.sdk as any);
  await until(() => fake.handled.length === 1);
  assert.equal(fake.handled[0]!.text, '');
  assert.equal(fake.handled[0]!.docComment?.noText, true);
  assert.deepEqual(fake.replies, []);
});

test('a file type without comment support is dropped quietly', async () => {
  const fake = setup();
  fake.comments.resolveTarget = async () => null;
  await fake.channel.handleSdkCommentEvent(event({ fileType: 'bitable' }), fake.sdk as any);
  await settle();
  assert.deepEqual([fake.handled.length, fake.replies.length], [0, 0]);
});

test('a list of allowed chats does not open comments to everyone: with any list in place, only listed users get through', async () => {
  const fake = setup();
  try {
    accessControlStore.replaceForTest({ allowed_chat_ids: ['oc_the_only_group'] });
    assert.equal(accessControlStore.allowsDocComment('ou_alice'), false);
    await fake.channel.handleSdkCommentEvent(event({ commentId: 'cmt_chat_list' }), fake.sdk as any);
    await settle();
    assert.deepEqual([fake.handled.length, fake.replies.length, fake.reactions.length], [0, 0, 0]);

    accessControlStore.replaceForTest({ allowed_chat_ids: ['oc_the_only_group'], allowed_user_ids: ['ou_alice'] });
    assert.equal(accessControlStore.allowsDocComment('ou_alice'), true);
    accessControlStore.replaceForTest({});
    assert.equal(accessControlStore.allowsDocComment('ou_anyone'), true, 'no list at all: open, as chats are');
  } finally {
    accessControlStore.replaceForTest({});
  }
});
