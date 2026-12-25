// Wiring test for how progress is shown (LARK_PROGRESS_MODE): real channel and reply sender, a fake Feishu client, fake agent processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { createApp } from '../src/bootstrap/app.js';
import { appConfig } from '../src/config.js';
import { fakeAdapter } from './helpers/fake-adapter.js';
import { failedRun, okRun, tick, type SpawnFn } from './helpers/runner-kit.js';

interface ApiCall { method: string; args: any }

async function makeApp(over: Partial<typeof appConfig> = {}, cot: { refused?: boolean; fails?: boolean } = {}) {
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressFirstDelayMs: 0, progressMinIntervalMs: 0, ...over };
  const spawn: SpawnFn = async (opts) => {
    opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell', detail: 'npm test' });
    await tick(20);
    return cot.fails ? failedRun('the agent broke') : okRun('sid', 'the answer');
  };
  const app = await createApp({ config, adapters: [fakeAdapter('a')], spawn, log: () => {} });
  const calls: ApiCall[] = [];
  const client = app.channel.getClient() as any;
  const record = (method: string, result: () => unknown) => async (args: any) => { calls.push({ method, args }); return result(); };
  client.im.v1.message.create = record('message.create', () => ({ data: { message_id: `om_created_${calls.length}` } }));
  client.im.v1.message.reply = record('message.reply', () => ({ data: { message_id: `om_replied_${calls.length}` } }));
  client.im.v1.message.update = record('message.update', () => ({}));
  client.im.v1.message.patch = record('message.patch', () => ({}));
  client.im.v1.messageReaction.create = record('reaction.create', () => ({ data: { reaction_id: 'r' } }));
  client.im.v1.messageReaction.delete = record('reaction.delete', () => ({}));
  client.cardkit.v1.card.create = record('card.create', () => ({ code: 0, data: { card_id: 'card_app_1' } }));
  client.cardkit.v1.card.batchUpdate = record('card.batchUpdate', () => ({ code: 0 }));
  client.cardkit.v1.card.update = record('card.update', () => ({ code: 0 }));
  client.request = async (req: any) => {
    calls.push({ method: `request ${req.method} ${req.url}`, args: req });
    if (!String(req.url).includes('/message_cot')) return { code: 0 };
    if (cot.refused) throw Object.assign(new Error('Request failed with status code 403'), { response: { status: 403, data: { code: 99991672 } } });
    return req.method === 'POST' && req.url.endsWith('/message_cot') ? { code: 0, data: { cot_id: 'cot_app_1', message_id: 'om_cot_app_1' } } : { code: 0 };
  };
  return { app, calls };
}

let seq = 0;
const sdkMessage = (over: Partial<NormalizedMessage> & { content: string }): NormalizedMessage => ({
  messageId: `om_cot_app_${++seq}`, chatId: `oc_cot_app_${seq}`, chatType: 'p2p', senderId: 'ou_app_user', rawContentType: 'text',
  mentionedBot: false, mentionAll: false, mentions: [], resources: [], createTime: Date.now(), ...over,
} as unknown as NormalizedMessage);
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}
const replies = (calls: ApiCall[]): string[] => calls.filter((c) => c.method === 'message.reply').map((c) => String(c.args?.data?.content ?? ''));
const answered = (calls: ApiCall[]) => until(() => replies(calls).some((c) => c.includes('the answer')), 'the answer');
const cotCalls = (calls: ApiCall[]): ApiCall[] => calls.filter((c) => c.method.includes('/message_cot'));
const cotEvents = (calls: ApiCall[]): Array<{ event_type: string; content: any }> => cotCalls(calls).filter((c) => c.method.startsWith('request PUT'))
  .flatMap((c) => c.args.data.events.map((e: any) => ({ event_type: e.event_type, content: JSON.parse(e.content) })));

test('LARK_PROGRESS_MODE=cot shows the steps in a thinking bubble under the question, closes it, and answers in a message of its own', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' });
  const m = sdkMessage({ content: 'run the tests' });
  await app.channel.handleSdkMessageEvent(m);
  await answered(calls);
  await until(() => cotEvents(calls).some((e) => e.event_type === 'RUN_FINISHED'), 'the bubble is closed');

  const created = cotCalls(calls).filter((c) => c.method === 'request POST /open-apis/im/v1/message_cot');
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.args.data, { receive_id: m.chatId, origin_message_id: m.messageId });
  const events = cotEvents(calls);
  assert.equal(events.find((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')!.content.delta, 'a');
  assert.deepEqual(events.filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.title), ['shell · npm test']);
  assert.match(events.filter((e) => e.event_type === 'REASONING_MESSAGE_CONTENT').at(-1)!.content.delta, /^Completed · 1step · ⏱️\d+s$/);
  assert.equal(calls.some((c) => c.method.startsWith('card.')), false, 'no card next to the bubble');
  assert.equal(calls.some((c) => c.method === 'message.update'), false, 'no text message either');
  // The bubble is closed before the answer goes out.
  const lastWrite = calls.map((c) => c.method).lastIndexOf('request PUT /open-apis/im/v1/message_cot');
  const answer = calls.findIndex((c) => String(c.args?.data?.content ?? '').includes('the answer'));
  assert.ok(lastWrite >= 0 && lastWrite < answer, `last write at ${lastWrite}, answer at ${answer}`);
});

test('in a group the bubble names the programs a command runs and nothing they are run on, like the card', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests', chatType: 'group', mentionedBot: true }));
  await answered(calls);
  assert.deepEqual(cotEvents(calls).filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.title), ['shell']);
});

test('inside a topic the bubble is created in that topic', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' });
  const m = sdkMessage({ content: 'and this?', chatType: 'group', mentionedBot: true, threadId: 'omt_topic_1', rootId: 'om_topic_root' } as never);
  await app.channel.handleSdkMessageEvent(m);
  await answered(calls);
  const created = cotCalls(calls).find((c) => c.method.startsWith('request POST') && c.method.endsWith('/message_cot'))!;
  assert.deepEqual(created.args.data, { receive_id: m.chatId, origin_message_id: m.messageId, reply_in_thread: true });
});

test('a quote-reply outside a topic gets its bubble as a plain reply, not as a topic', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' });
  const m = sdkMessage({ content: 'and this one?', rootId: 'om_quoted_earlier', parentId: 'om_quoted_earlier' } as never);
  await app.channel.handleSdkMessageEvent(m);
  await answered(calls);
  const created = cotCalls(calls).find((c) => c.method.startsWith('request POST') && c.method.endsWith('/message_cot'))!;
  assert.equal(created.args.data.reply_in_thread, undefined);
});

test('an app that may not use the bubble gets the card instead', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' }, { refused: true });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  assert.equal(cotCalls(calls).length, 1, 'asked once');
  assert.equal(calls.filter((c) => c.method === 'card.create').length, 1);

  calls.length = 0;
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'once more' }));
  await answered(calls);
  assert.equal(cotCalls(calls).length, 0, 'not asked again right away');
  assert.equal(calls.filter((c) => c.method === 'card.create').length, 1);
});

test('with nothing configured progress is the bubble', async () => {
  const { app, calls } = await makeApp();
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  assert.equal(cotCalls(calls).filter((c) => c.method.startsWith('request POST') && c.method.endsWith('/message_cot')).length, 1);
  assert.equal(calls.some((c) => c.method.startsWith('card.')), false);
});

test('LARK_PROGRESS_MODE=card shows the card and never calls the bubble interface', async () => {
  const { app, calls } = await makeApp({ progressMode: 'card' });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  assert.equal(cotCalls(calls).length, 0);
  assert.equal(calls.filter((c) => c.method === 'card.create').length, 1);
});

test('LARK_PROGRESS_MODE=text keeps progress in a text message', async () => {
  const { app, calls } = await makeApp({ progressMode: 'text' });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  assert.equal(calls.some((c) => c.method.startsWith('card.')), false);
  assert.equal(cotCalls(calls).length, 0);
  assert.ok(replies(calls).some((c) => c.includes('Working · a · 1step')));
});

test('LARK_PROGRESS_MODE=off shows no progress at all', async () => {
  const { app, calls } = await makeApp({ progressMode: 'off' });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  await tick(30);
  assert.equal(calls.some((c) => c.method.startsWith('card.')), false);
  assert.equal(cotCalls(calls).length, 0);
  assert.equal(replies(calls).some((c) => c.includes('Working')), false);
  assert.equal(calls.filter((c) => c.method === 'message.reply').length, 1, 'only the answer');
});

test('a turn that fails ends its bubble as an error, not as completed', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' }, { fails: true });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await until(() => cotCalls(calls).some((c) => c.method.includes('/complete/')), 'the bubble is closed');
  const complete = cotCalls(calls).find((c) => c.method.includes('/complete/'))!;
  assert.equal(complete.args.params.reason, 'error');
  assert.equal(cotEvents(calls).some((e) => e.event_type === 'RUN_FINISHED'), false);
  assert.match(cotEvents(calls).filter((e) => e.event_type === 'REASONING_MESSAGE_CONTENT').at(-1)!.content.delta, /^Failed · /);
});

test('LARK_PROGRESS_CARD=false does not switch off the card a bubble falls back to', async () => {
  const { app, calls } = await makeApp({ progressCard: false, progressMode: 'cot' }, { refused: true });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await answered(calls);
  assert.equal(calls.filter((c) => c.method === 'card.create').length, 1);
});

test('the app closes the bubbles that are still open when it is told to wind down', async () => {
  const { app, calls } = await makeApp({ progressMode: 'cot' });
  // A turn that is still running when the connector stops.
  void app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await until(() => cotCalls(calls).some((c) => c.method.startsWith('request PUT')), 'the bubble is up');
  await app.closeProgress(500);
  assert.ok(cotCalls(calls).some((c) => c.method.includes('/complete/') || JSON.stringify(c.args.data ?? {}).includes('RUN_FINISHED')), 'the bubble was closed');
});

test('winding down is nothing to do when progress is not a bubble', async () => {
  const { app } = await makeApp({ progressMode: 'card' });
  await app.closeProgress(100);
});
