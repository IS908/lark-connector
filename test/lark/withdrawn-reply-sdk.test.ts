// Against the real channel SDK, not a stand-in: what happens to a reply whose target the user has
// withdrawn meanwhile. From 0.7 on the SDK posts the content as a new message that answers nothing in
// particular, instead of failing. The owner accepted that on 2026-12-12: the work was done, and the
// answer is worth having even when the question is gone. Before 0.7 the connector skipped the answer.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import { createSdkLarkTransport } from '../../src/infra/lark/lark-transport.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

function setup() {
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };
  const channel = createLarkChannel({ appId: 'cli_test', appSecret: 'test', transport: 'websocket', logger: quiet } as never) as any;
  const calls: string[] = [];
  const withdrawn = () => Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { code: 230011, msg: 'The message was withdrawn.' } },
  });
  channel.rawClient.im.v1.message.reply = async () => { calls.push('reply'); throw withdrawn(); };
  channel.rawClient.im.v1.message.create = async (req: any) => { calls.push(`create:${req.data.msg_type}`); return { data: { message_id: 'om_new' } }; };
  channel.rawClient.im.v1.messageReaction = { create: async () => ({ data: {} }), delete: async () => ({}), list: async () => ({ data: { items: [] } }) };
  const transport = createSdkLarkTransport(channel, channel.rawClient, {});
  return { channel, transport, calls };
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
}

test('a reply to a message that was withdrawn is posted as a new message in the chat', async () => {
  const { channel, transport, calls } = setup();
  const result = await quietly(() => sendFeishuReply({ client: channel.rawClient, transport }, { chat_id: 'oc_group', reply_to: 'om_withdrawn', text: 'the answer to the withdrawn question' }));

  assert.equal(result.isError, undefined);
  assert.equal(result.skippedReason, undefined);
  assert.deepEqual(calls, ['reply', 'create:text'], 'tried as a reply first, then sent on its own');
});

test('a message that answers nothing in particular still goes through the SDK', async () => {
  const { channel, transport, calls } = setup();
  const result = await quietly(() => sendFeishuReply({ client: channel.rawClient, transport }, { chat_id: 'oc_group', text: 'a notice', routing: 'standalone' }));
  assert.equal(result.isError, undefined);
  assert.deepEqual(calls, ['create:text']);
});
