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
  const uuids: string[] = [];
  channel.rawClient.im.v1.message.reply = async (req: any) => { calls.push('reply'); uuids.push(req.data.uuid); throw withdrawn(); };
  channel.rawClient.im.v1.message.create = async (req: any) => { calls.push(`create:${req.data.msg_type}`); uuids.push(req.data.uuid); return { data: { message_id: 'om_new' } }; };
  channel.rawClient.im.v1.message.list = async () => ({ data: { items: [] } });
  channel.rawClient.im.v1.messageReaction = { create: async () => ({ data: {} }), delete: async () => ({}), list: async () => ({ data: { items: [] } }) };
  const transport = createSdkLarkTransport(channel, channel.rawClient, {});
  return { channel, transport, calls, uuids };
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

// An answer that waits for the network carries a fixed id, and with an id the transport sends it itself
// instead of handing it to the SDK. What happens to it when its question is gone must not depend on that.
for (const [where, extra] of [['outside a topic', {}], ['inside a topic with nothing else to hang on', { thread_id: 'omt_topic' }]] as const) {
  test(`an answer with a fixed id to a withdrawn message, ${where}, is posted in the chat like one without`, async () => {
    const { channel, transport, calls, uuids } = setup();
    const result = await quietly(() => sendFeishuReply({ client: channel.rawClient, transport }, { chat_id: 'oc_group', reply_to: 'om_withdrawn', text: 'the answer to the withdrawn question', idempotencyKey: 'turn:abc', ...extra }));
    assert.equal(result.isError, undefined);
    assert.equal(result.skippedReason, undefined);
    assert.deepEqual([calls[0], calls.at(-1)], ['reply', 'create:text']);
    assert.notEqual(uuids.at(-1), uuids[0], 'an id Feishu has seen with a reply it refused is not offered again with another request');
    assert.equal(result.messageIds?.[0], 'om_new');
  });
}
