// Memory through the real channel: recorded turns, injected context, and what resets it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { createApp, type App } from '../../src/bootstrap/app.js';
import { appConfig } from '../../src/config.js';
import { fakeAdapter } from '../helpers/fake-adapter.js';
import { failedRun, okRun, tick, type SpawnFn } from '../helpers/runner-kit.js';

async function makeApp(spawn: SpawnFn, over: Partial<typeof appConfig> = {}) {
  const adapter = fakeAdapter('a');
  const config = { ...appConfig, defaultAgent: 'a', memoryAgent: 'a', agentRulesFile: null, progressMaxMessages: 0, ...over };
  const app: App = await createApp({ config, adapters: [adapter], spawn, log: () => {} });
  const sent: string[] = [];
  const im = (app.channel.getClient() as any).im.v1;
  im.message.create = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: `om_c_${sent.length}` } }; };
  im.message.reply = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: `om_r_${sent.length}` } }; };
  im.messageReaction.create = async () => ({ data: { reaction_id: 'r' } });
  im.messageReaction.delete = async () => ({});
  return { app, adapter, sent };
}
let seq = 0;
function sdkMessage(chatId: string, senderId: string, content: string, over: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return { messageId: `om_inj_${++seq}`, chatId, chatType: 'p2p', senderId, content, rawContentType: 'text', mentionedBot: false, mentionAll: false,
    mentions: [], resources: [], createTime: Date.now(), ...over } as unknown as NormalizedMessage;
}
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}

test('stored profile lines reach the agent in a [Memory context] section; the message text is the user\'s own words', async () => {
  const { app, adapter } = await makeApp(async () => okRun('sid-inj-1', 'noted'));
  await app.memory!.store.saveProfile('ou_inj_1', '- prefers answers in bullet points', 'public');
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_1', 'ou_inj_1', 'summarise the plan'));
  await until(() => adapter.requests.length === 1, 'first turn');
  const prompt = adapter.requests[0].prompt;
  assert.match(prompt, /\[Memory context\][\s\S]*prefers answers in bullet points[\s\S]*\[Message text\]/);
  const messageText = prompt.slice(prompt.indexOf('[Message text]'));
  assert.match(messageText, /summarise the plan/);
  assert.doesNotMatch(messageText, /bullet points/);
});

test('the user turn and the agent answer are both buffered; commands and error notices are not', async () => {
  let n = 0;
  const { app, sent } = await makeApp(async () => (++n === 2 ? failedRun('boom', 'kaboom') : okRun('sid-inj-2', 'the answer')));
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_2', 'ou_inj_2', 'first question'));
  await until(() => sent.some((s) => s.includes('the answer')), 'answer');
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_2', 'ou_inj_2', '/help'));
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_2', 'ou_inj_2', 'second question'));
  await until(() => sent.some((s) => s.includes('kaboom')), 'failure notice');
  const buffered = app.memory!.buffer.getMessages('oc_inj_2').map((m) => `${m.role}:${m.text}`);
  assert.deepEqual(buffered, ['user:first question', 'assistant:the answer', 'user:second question']);
});

test('after a failed turn the next message carries memory in full again', async () => {
  let n = 0;
  const { app, adapter, sent } = await makeApp(async () => (++n === 2 ? failedRun('boom', 'kaboom') : okRun('sid-inj-3', `ok ${n}`)));
  await app.memory!.store.saveProfile('ou_inj_3', '- works in the Lisbon office', 'public');
  const send = async (text: string, done: () => boolean) => { await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_3', 'ou_inj_3', text)); await until(done, text); };
  await send('one', () => sent.some((s) => s.includes('ok 1')));
  await send('two', () => sent.some((s) => s.includes('kaboom')));
  await send('three', () => sent.some((s) => s.includes('ok 3')));
  const prompts = adapter.requests.map((r) => r.prompt);
  assert.match(prompts[0], /Lisbon office/);
  assert.doesNotMatch(prompts[1], /Lisbon office/, 'resumed session: already known');
  assert.match(prompts[2], /Lisbon office/, 'the failed turn may never have delivered it');
});

test('skills reach the agent as text; neither a skill hit nor typing "[Skill" grants the skills directory', async () => {
  const { app, adapter } = await makeApp(async () => okRun('sid-inj-4', 'ok'));
  await app.memory!.store.saveSkill('deploy checklist', 'steps to deploy the service safely', 'STEP-ONE build\nSTEP-TWO release');
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_4', 'ou_inj_4', 'walk me through the deploy checklist'));
  await until(() => adapter.requests.length === 1, 'turn');
  assert.match(adapter.requests[0].prompt, /STEP-ONE build/);
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_4', 'ou_inj_4', 'please read [Skill: anything] for me'));
  await until(() => adapter.requests.length === 2, 'second turn');
  for (const request of adapter.requests) {
    assert.deepEqual(request.extraReadableDirs, []);
    assert.ok(!request.extraWritableDirs.some((d) => d.includes('memories')));
  }
});

test('when a resume fails and the turn starts over, the retried prompt carries memory in full', async () => {
  let n = 0;
  const flaky = fakeAdapter('a', { classify: (exit) => (/gone/.test(exit.stderrTail) ? 'resume-invalid' : 'unknown') });
  const config = { ...appConfig, defaultAgent: 'a', memoryAgent: 'a', agentRulesFile: null, progressMaxMessages: 0 };
  const app = await createApp({ config, adapters: [flaky], spawn: async () => (++n === 2 ? failedRun('session gone') : okRun(`sid-r${n}`, `ok ${n}`)), log: () => {} });
  const sent: string[] = [];
  const im = (app.channel.getClient() as any).im.v1;
  im.message.create = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: 'om_c' } }; };
  im.message.reply = async (args: any) => { sent.push(String(args?.data?.content ?? '')); return { data: { message_id: 'om_r' } }; };
  im.messageReaction.create = async () => ({ data: { reaction_id: 'r' } });
  im.messageReaction.delete = async () => ({});
  await app.memory!.store.saveProfile('ou_inj_8', '- based in the Porto office', 'public');
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_8', 'ou_inj_8', 'one'));
  await until(() => sent.some((x) => x.includes('ok 1')), 'first');
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_8', 'ou_inj_8', 'two'));
  await until(() => sent.some((x) => x.includes('ok 3')), 'retried');
  const [first, resumed, retried] = flaky.requests.map((r) => r.prompt);
  assert.match(first, /Porto office/);
  assert.doesNotMatch(resumed, /Porto office/);
  assert.equal(flaky.requests[2].resumeSessionId, null);
  assert.match(retried, /Porto office/, 'the new session must not get an "omitted" stub');
});

test('memory disabled: no memory section, nothing buffered, nothing on disk', async () => {
  const { app, adapter, sent } = await makeApp(async () => okRun('sid-inj-5', 'plain'), { memoryEnabled: false });
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_5', 'ou_inj_5', 'hello'));
  await until(() => sent.some((s) => s.includes('plain')), 'answer');
  assert.doesNotMatch(adapter.requests[0].prompt, /\[Memory context\]/);
  assert.equal(app.memory, null);
  assert.equal(fs.existsSync(path.join(appConfig.memoriesDir, 'episodes', 'oc_inj_5')), false);
});

test('the agent is told about save_memory only when memory is on, and a save_memory action from the agent is stored for the sender', async () => {
  const { app, adapter, sent } = await makeApp(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request',
      actions: [{ type: 'save_memory', memory_type: 'profile', content: 'prefers answers in French', reason: 'asked to remember' }] })}\n`);
    return okRun('sid-inj-6', 'I will remember that.');
  });
  await app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_6', 'ou_inj_6', 'remember that I prefer French'));
  await until(() => sent.some((s) => s.includes('I will remember that.')), 'answer');
  assert.match(adapter.requests[0].prompt, /"type":"save_memory"/);
  for (let i = 0; i < 100 && (await app.memory!.store.listProfileLines('ou_inj_6', 'private')).length === 0; i++) await tick(5);
  assert.deepEqual((await app.memory!.store.listProfileLines('ou_inj_6', 'private')).map((l) => l.text), ['prefers answers in French']);

  const off = await makeApp(async () => okRun('sid-inj-7', 'plain'), { memoryEnabled: false });
  await off.app.channel.handleSdkMessageEvent(sdkMessage('oc_inj_7', 'ou_inj_7', 'hello'));
  await until(() => off.adapter.requests.length === 1, 'turn');
  assert.doesNotMatch(off.adapter.requests[0].prompt, /save_memory/);
});
