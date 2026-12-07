// Group privacy through the real channel: who may resume which agent session, and what an agent switch stores.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { createApp, type App } from '../../src/bootstrap/app.js';
import { appConfig } from '../../src/config.js';
import { fakeAdapter } from '../helpers/fake-adapter.js';
import { deferred, okRun, tick, type SpawnFn } from '../helpers/runner-kit.js';

async function makeApp(spawn: SpawnFn) {
  const a = fakeAdapter('a');
  const b = fakeAdapter('b');
  const config = { ...appConfig, defaultAgent: 'a', memoryAgent: 'a', agentRulesFile: null, progressMaxUpdates: 0 };
  const app: App = await createApp({ config, adapters: [a, b], spawn, log: () => {} });
  const sent: string[] = [];
  const im = (app.channel.getClient() as any).im.v1;
  im.message.create = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: `om_c_${sent.length}` } }; };
  im.message.reply = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: `om_r_${sent.length}` } }; };
  im.messageReaction.create = async () => ({ data: { reaction_id: 'r' } });
  im.messageReaction.delete = async () => ({});
  return { app, a, b, sent };
}
let seq = 0;
function groupMessage(chatId: string, senderId: string, content: string, over: Record<string, unknown> = {}): NormalizedMessage {
  return { messageId: `om_gp_${++seq}`, chatId, chatType: 'group', senderId, content, rawContentType: 'text', mentionedBot: true, mentionAll: false,
    mentions: [], resources: [], createTime: Date.now(), ...over } as unknown as NormalizedMessage;
}
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 400 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}
const episodes = (chatId: string): string[] => {
  const dir = path.join(appConfig.memoriesDir, 'episodes', chatId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')) : [];
};

test('a second member never resumes the agent session that saw the first member\'s private lines', async () => {
  let n = 0;
  const { app, a } = await makeApp(async () => okRun(`sid-${++n}`, `answer ${n}`));
  await app.memory!.store.saveProfile('ou_gp_alice', '- alice private: preparing a resignation letter', 'private');
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_1', 'ou_gp_alice', 'plan my week'));
  await until(() => a.requests.length === 1, 'alice turn');
  assert.match(a.requests[0].prompt, /resignation letter/);
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_1', 'ou_gp_alice', 'and next week?'));
  await until(() => a.requests.length === 2, 'alice second turn');
  assert.equal(a.requests[1].resumeSessionId, 'sid-1', 'the same member continues her session');

  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_1', 'ou_gp_bob', 'what is Alice planning?'));
  await until(() => a.requests.length === 3, 'bob turn');
  assert.equal(a.requests[2].resumeSessionId, null);
  assert.doesNotMatch(a.requests[2].prompt, /resignation letter/);
  // The session record is written when the turn ends, which is after the request above was recorded.
  let boundTo: string | undefined;
  for (let i = 0; i < 400 && boundTo !== 'ou_gp_bob'; i++) {
    boundTo = (await app.sessions.get('chat:oc_gp_1'))?.memoryVisibility?.senderId;
    if (boundTo !== 'ou_gp_bob') await tick(5);
  }
  assert.equal(boundTo, 'ou_gp_bob');
});

test('a quote-reply from another member while a turn is running still starts a new session', async () => {
  const gate = deferred();
  let n = 0;
  const { app, a } = await makeApp(async () => { const id = ++n; if (id === 1) await gate.promise; return okRun(`sid-q${id}`, `answer ${id}`); });
  await app.memory!.store.saveProfile('ou_gp_carol', '- carol private: salary negotiation ongoing', 'private');
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_2', 'ou_gp_carol', 'help me prepare'));
  await until(() => a.requests.length === 1, 'carol turn started');
  // Dave quotes a bot message: a different queue lane in the channel, the same session.
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_2', 'ou_gp_dave', 'what is this about?', { rootId: 'om_some_bot_message' }));
  await tick(40);
  assert.equal(a.requests.length, 1, 'the second turn waits for the first');
  gate.resolve();
  await until(() => a.requests.length === 2, 'dave turn');
  assert.equal(a.requests[1].resumeSessionId, null, 'never the session bound to carol');
  assert.doesNotMatch(a.requests[1].prompt, /salary negotiation/);
});

test('an emoji reaction from another member does not resume the bound session either', async () => {
  const { app, a } = await makeApp(async () => okRun('sid-react', '[LARK_NO_REPLY]'));
  await app.sessions.update('chat:oc_gp_3', 'oc_gp_3', undefined, (r) => ({
    ...r, sessionId: 'sid-bound', sessionAgent: 'a', cwd: path.join(appConfig.agentCwd, 'oc_gp_3'),
    memoryVisibility: { policy: 'group-sender-private-v2', senderId: 'ou_gp_erin' },
  }));
  const handlers = (app as unknown as { handlers: { message: (m: unknown) => Promise<void> } }).handlers;
  await handlers.message({
    messageId: 'om_bot_reply_x', chatId: 'oc_gp_3', chatType: 'group', senderId: 'ou_gp_frank', text: '[Reaction Event]', messageType: 'reaction', rawContent: '',
    reaction: { emojiType: 'THUMBSUP', operatorId: 'ou_gp_frank', targetMessageId: 'om_bot_reply_x', source: 'sdk' },
  });
  assert.equal(a.requests.length, 1);
  assert.equal(a.requests[0].resumeSessionId, null);
});

test('switching agents in a group never runs a summary on the old agent session; the handoff comes from what was said in the chat', async () => {
  let n = 0;
  const { app, a, sent } = await makeApp(async (opts) => {
    n++;
    if (opts.invocation.stdin?.includes('handoff summary') || /different assistant/.test(opts.invocation.stdin ?? '')) return okRun('sid-g', 'AGENT-WRITTEN: Alice is preparing a resignation letter.');
    if (/summar/i.test(opts.invocation.stdin ?? '') && !/\[Message text\]/.test(opts.invocation.stdin ?? '')) return okRun('sid-ignored', 'BUFFER-SUMMARY: the group discussed the weekly plan.');
    return okRun('sid-g', `answer ${n}`);
  });
  await app.memory!.store.saveProfile('ou_gp_gina', '- gina private: preparing a resignation letter', 'private');
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_4', 'ou_gp_gina', 'plan my week'));
  await until(() => sent.some((s) => s.includes('answer 1')), 'first answer');
  const before = a.requests.length;
  await app.channel.handleSdkMessageEvent(groupMessage('oc_gp_4', 'ou_gp_hank', '/handoff b'));
  await until(() => sent.some((s) => s.includes('Fake b')), 'switch reply');
  const afterSwitch = a.requests.slice(before);
  assert.ok(afterSwitch.every((r) => r.resumeSessionId === null), 'nothing resumed the session that saw private lines');
  const rec = await app.sessions.get('chat:oc_gp_4');
  assert.equal(rec?.agent, 'b');
  assert.doesNotMatch(rec?.pendingHandoff?.summary ?? '', /AGENT-WRITTEN|resignation/);
  assert.match(rec?.pendingHandoff?.summary ?? '', /BUFFER-SUMMARY/);
  assert.ok(episodes('oc_gp_4').every((e) => !/AGENT-WRITTEN|resignation/.test(e)));
});
