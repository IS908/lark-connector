// Wiring test for the progress card: real channel and reply sender, a fake Feishu client, fake agent processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { createApp } from '../src/bootstrap/app.js';
import { appConfig } from '../src/config.js';
import { fakeAdapter } from './helpers/fake-adapter.js';
import { okRun, tick, type SpawnFn } from './helpers/runner-kit.js';

interface ApiCall { method: string; args: any }

async function makeApp(spawn: SpawnFn, over: Partial<typeof appConfig> = {}, card: { createFails?: boolean; cardMessageFails?: boolean } = {}) {
  // These tests are about the card; what is shown by default is another surface.
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressFirstDelayMs: 0, progressMinIntervalMs: 0, progressMode: 'card' as const, ...over };
  const app = await createApp({ config, adapters: [fakeAdapter('a')], spawn, log: () => {} });
  const calls: ApiCall[] = [];
  const client = app.channel.getClient() as any;
  const record = (method: string, result: () => unknown) => async (args: any) => { calls.push({ method, args }); return result(); };
  client.im.v1.message.create = record('message.create', () => ({ data: { message_id: `om_created_${calls.length}` } }));
  client.im.v1.message.reply = async (args: any) => {
    calls.push({ method: 'message.reply', args });
    if (card.cardMessageFails && args?.data?.msg_type === 'interactive') throw Object.assign(new Error('refused'), { response: { status: 400, data: { code: 230099 } } });
    return { data: { message_id: `om_replied_${calls.length}` } };
  };
  client.im.v1.message.update = record('message.update', () => ({}));
  client.im.v1.message.patch = record('message.patch', () => ({}));
  client.im.v1.messageReaction.create = record('reaction.create', () => ({ data: { reaction_id: 'r' } }));
  client.im.v1.messageReaction.delete = record('reaction.delete', () => ({}));
  client.cardkit.v1.card.create = record('card.create', () => {
    if (card.createFails) throw Object.assign(new Error('denied'), { response: { data: { code: 99991672 } } });
    return { code: 0, data: { card_id: 'card_app_1' } };
  });
  client.cardkit.v1.card.batchUpdate = record('card.batchUpdate', () => ({ code: 0 }));
  client.cardkit.v1.card.update = record('card.update', () => ({ code: 0 }));
  return { app, calls };
}

let seq = 0;
const sdkMessage = (over: Partial<NormalizedMessage> & { content: string }): NormalizedMessage => ({
  messageId: `om_card_app_${++seq}`, chatId: `oc_card_app_${seq}`, chatType: 'p2p', senderId: 'ou_app_user', rawContentType: 'text',
  mentionedBot: false, mentionAll: false, mentions: [], resources: [], createTime: Date.now(), ...over,
} as unknown as NormalizedMessage);
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}
const working: SpawnFn = async (opts) => {
  opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell', detail: 'npm test' });
  await tick(20);
  return okRun('sid', 'the answer');
};
const contents = (calls: ApiCall[], method: string): string[] => calls.filter((c) => c.method === method).map((c) => String(c.args?.data?.content ?? ''));

test('a turn that takes a while puts up one progress card as a reply, closes it, and answers in a message of its own', async () => {
  const { app, calls } = await makeApp(working);
  const m = sdkMessage({ content: 'run the tests' });
  await app.channel.handleSdkMessageEvent(m);
  await until(() => contents(calls, 'message.reply').some((c) => c.includes('the answer')), 'the answer');

  const created = calls.filter((c) => c.method === 'card.create');
  assert.equal(created.length, 1);
  const card = JSON.parse(created[0].args.data.data);
  assert.match(card.body.elements[0].text.content, /^Working · a · 1step · ⏱️\d+s$/);
  assert.equal(card.body.elements[1].elements[0].text.content, '· shell · npm test');

  const carrier = calls.find((c) => c.method === 'message.reply' && c.args.data.msg_type === 'interactive');
  assert.ok(carrier, 'the card is sent as a reply');
  assert.equal(carrier.args.path.message_id, m.messageId);
  assert.deepEqual(JSON.parse(carrier.args.data.content), { type: 'card', data: { card_id: 'card_app_1' } });

  const updates = calls.filter((c) => c.method === 'card.batchUpdate');
  assert.ok(updates.length >= 1);
  const closing = JSON.parse(updates.at(-1)!.args.data.actions);
  assert.match(closing[0].params.element.text.content, /^Completed · 1step · ⏱️\d+s$/);
  assert.deepEqual(updates.map((u) => u.args.data.sequence), updates.map((_, i) => i + 1));
  assert.equal(calls.some((c) => c.method === 'message.update'), false, 'no text message is edited');

  const order = calls.map((c) => c.method).filter((method) => method === 'card.batchUpdate' || method === 'message.reply');
  assert.equal(order.at(-1), 'message.reply', 'the card is closed before the answer goes out');
});

test('an app without the card permission still gets a progress card: an ordinary card message, patched in place', async () => {
  const { app, calls } = await makeApp(working, {}, { createFails: true });
  const m = sdkMessage({ content: 'run the tests' });
  await app.channel.handleSdkMessageEvent(m);
  await until(() => contents(calls, 'message.reply').some((c) => c.includes('the answer')), 'the answer');

  const carrier = calls.find((c) => c.method === 'message.reply' && c.args.data.msg_type === 'interactive');
  assert.ok(carrier, 'a card message was sent');
  assert.equal(carrier.args.path.message_id, m.messageId);
  assert.equal(carrier.args.data.reply_in_thread, undefined);
  const card = JSON.parse(carrier.args.data.content);
  assert.equal(card.schema, '2.0');
  assert.match(card.body.elements[0].text.content, /^Working · a · 1step/);

  const patches = calls.filter((c) => c.method === 'message.patch');
  assert.ok(patches.length >= 1);
  assert.match(JSON.parse(patches.at(-1)!.args.data.content).body.elements[0].text.content, /^Completed · 1step · ⏱️\d+s$/);
  assert.equal(calls.some((c) => c.method === 'card.batchUpdate' || c.method === 'message.update'), false);
});

test('when the card message cannot be sent either, progress is a text message', async () => {
  const { app, calls } = await makeApp(working, {}, { createFails: true, cardMessageFails: true });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await until(() => contents(calls, 'message.reply').some((c) => c.includes('the answer')), 'the answer');

  assert.ok(contents(calls, 'message.reply').some((c) => c.includes('Working · a · 1step')), contents(calls, 'message.reply').join(' | '));
  assert.ok(calls.some((c) => c.method === 'message.update'), 'the text message is closed by an edit');
});

test('a quote-reply gets its progress card as a plain reply, not as a topic', async () => {
  const { app, calls } = await makeApp(working);
  const m = sdkMessage({ content: 'and this one?', rootId: 'om_quoted_earlier', parentId: 'om_quoted_earlier' } as never);
  await app.channel.handleSdkMessageEvent(m);
  await until(() => contents(calls, 'message.reply').some((c) => c.includes('the answer')), 'the answer');

  const carrier = calls.find((c) => c.method === 'message.reply' && c.args.data.msg_type === 'interactive');
  assert.ok(carrier);
  assert.equal(carrier.args.path.message_id, m.messageId);
  assert.notEqual(carrier.args.data.reply_in_thread, true);
});

test('LARK_PROGRESS_MODE=text keeps progress in a text message and never asks for a card', async () => {
  const { app, calls } = await makeApp(working, { progressMode: 'text' });
  await app.channel.handleSdkMessageEvent(sdkMessage({ content: 'run the tests' }));
  await until(() => contents(calls, 'message.reply').some((c) => c.includes('the answer')), 'the answer');
  assert.equal(calls.some((c) => c.method.startsWith('card.')), false);
});
