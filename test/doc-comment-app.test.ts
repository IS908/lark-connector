// Wiring test for comments in cloud documents: real channel, real memory and reply routing, a fake
// comment API and fake agent processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommentEvent, CommentReply } from '@larksuite/channel';
import { createApp, type App } from '../src/bootstrap/app.js';
import { appConfig } from '../src/config.js';
import type { AgentTurnRequest } from '../src/ports/agent.js';
import { fakeAdapter } from './helpers/fake-adapter.js';
import { okRun, tick, type SpawnFn } from './helpers/runner-kit.js';

const BOT = 'ou_bot';
const reply = (id: string, text: string): CommentReply => ({
  reply_id: id, content: { elements: [{ type: 'person', person: { user_id: BOT } }, { type: 'text_run', text_run: { text } }] },
});
let seq = 0;
const event = (over: Partial<CommentEvent> = {}): CommentEvent => ({
  fileToken: `dox_app_${++seq}`, fileType: 'docx', commentId: 'cmt_1', operator: { openId: 'ou_commenter' }, mentionedBot: true, timestamp: Date.now(), ...over,
});

interface Made {
  app: App;
  requests: Record<'a' | 'b', AgentTurnRequest[]>;
  /** What went to chats through the message API. */
  chatSends: string[];
  /** What was posted as comments. */
  commentReplies: Array<{ fileToken: string; commentId: string; text: string }>;
  sdk: (text: string) => unknown;
}

async function makeApp(spawn: SpawnFn): Promise<Made> {
  const a = fakeAdapter('a');
  const b = fakeAdapter('b');
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null };
  const app = await createApp({ config, adapters: [a, b], spawn, log: () => {} });
  app.channel.setBotOpenId(BOT);
  const client = app.channel.getClient() as any;
  const chatSends: string[] = [];
  const record = async (args: any) => { chatSends.push(String(args?.data?.content ?? '')); return { data: { message_id: `om_${chatSends.length}` } }; };
  client.im.v1.message.create = record;
  client.im.v1.message.reply = record;
  client.drive.v1.meta.batchQuery = async () => ({ data: { metas: [{ title: '季度计划' }] } });
  client.docx.v1.document.rawContent = async () => ({ data: { content: '文档的正文' } });
  client.contact.v3.user.get = async () => ({ data: { user: { name: 'Commenter' } } });
  const commentReplies: Made['commentReplies'] = [];
  const sdk = (text: string) => ({
    comments: {
      resolveTarget: async (fileToken: string, fileType: string) => ({ fileToken, fileType }),
      fetch: async (_target: unknown, commentId: string) => ({ commentId, replies: [reply('r_1', ` ${text}`)], quote: '被选中的原文', isWhole: false }),
      reply: async (target: { fileToken: string }, commentId: string, body: string) => { commentReplies.push({ fileToken: target.fileToken, commentId, text: body }); },
      addReaction: async () => true,
    },
  });
  return { app, requests: { a: a.requests, b: b.requests }, chatSends, commentReplies, sdk };
}

async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}
const replyAgent: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `answer from ${opts.invocation.command}`);

test('a comment that mentions the bot is answered by the agent in the comment thread, and nothing goes to a chat', async () => {
  const { app, requests, chatSends, commentReplies, sdk } = await makeApp(replyAgent);
  const e = event();
  await app.channel.handleSdkCommentEvent(e, sdk('这段话是什么意思？') as any);
  await until(() => commentReplies.length === 1, 'the reply in the thread');

  assert.deepEqual(commentReplies, [{ fileToken: e.fileToken, commentId: 'cmt_1', text: 'answer from fake-a' }]);
  assert.deepEqual(chatSends, []);
  assert.match(requests.a[0].prompt, /这段话是什么意思？/);
  assert.match(requests.a[0].prompt, /\[Document comment\]/);
  assert.equal((await app.sessions.get(`chat:doc:${e.fileToken}:thread:cmt_1`))?.sessionId, 'sid-fake-a');
});

test('what was said in a comment thread is kept for memory under that thread', async () => {
  const { app, commentReplies, sdk } = await makeApp(replyAgent);
  const e = event();
  await app.channel.handleSdkCommentEvent(e, sdk('记一下：下周三评审') as any);
  await until(() => commentReplies.length === 1, 'the reply in the thread');

  const buffered = app.memory!.buffer.getMessages(`doc:${e.fileToken}`);
  assert.deepEqual(buffered.map((m) => [m.role, m.threadId, m.text]), [
    ['user', 'cmt_1', '记一下：下周三评审'], ['assistant', 'cmt_1', 'answer from fake-a'],
  ]);
});

test('a comment turn is given the public profile of the commenter only: a comment is read by everyone who can open the document', async () => {
  const { app, requests, commentReplies, sdk } = await makeApp(replyAgent);
  await app.memory!.store.saveProfile('ou_commenter', 'PUBLIC-FACT prefers short answers', 'public');
  await app.memory!.store.saveProfile('ou_commenter', 'PRIVATE-FACT is looking for a new job', 'private');
  await app.channel.handleSdkCommentEvent(event(), sdk('帮我改写这一段') as any);
  await until(() => commentReplies.length === 1, 'the reply in the thread');

  assert.match(requests.a[0].prompt, /PUBLIC-FACT/);
  assert.doesNotMatch(requests.a[0].prompt, /PRIVATE-FACT/);
});

test('a comment that names an agent is answered by that agent; a command that has no place in a comment gets a note there', async () => {
  const { app, requests, chatSends, commentReplies, sdk } = await makeApp(replyAgent);
  const e = event();
  await app.channel.handleSdkCommentEvent(e, sdk('/b 这段话是什么意思？') as any);
  await until(() => commentReplies.some((r) => r.text === 'answer from fake-b'), 'the other agent\'s reply');
  assert.equal(requests.a.length, 0);
  assert.equal((await app.sessions.get(`chat:doc:${e.fileToken}:thread:cmt_1`))?.sessionAgent, 'b');

  await app.channel.handleSdkCommentEvent({ ...e, replyId: 'r_1' }, sdk('/compact') as any);
  await until(() => commentReplies.some((r) => /评论里只支持/.test(r.text)), 'the note');
  assert.deepEqual(chatSends, []);
});
