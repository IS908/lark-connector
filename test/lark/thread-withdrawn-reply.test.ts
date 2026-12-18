// Against the real channel SDK: an answer whose question was withdrawn inside a thread. Left to
// itself the SDK posts it as a new message in the chat, outside the thread it belongs to. It has to
// stay in the thread, hung on another message there, for as long as the thread has one that takes it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import { createSdkLarkTransport } from '../../src/infra/lark/lark-transport.js';
import { BotMessageTracker, LatestMessageTracker } from '../../src/infra/lark/message-trackers.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

function setup(withdrawn: string[], failing: Record<string, () => unknown> = {}) {
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };
  const channel = createLarkChannel({ appId: 'cli_test', appSecret: 'test', transport: 'websocket', logger: quiet } as never) as any;
  const calls: string[] = [];
  const uuids: Array<string | undefined> = [];
  const gone = () => Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { code: 230011, msg: 'The message was withdrawn.' } },
  });
  let sent = 0;
  channel.rawClient.im.v1.message.reply = async (req: any) => {
    const target = req.path.message_id;
    uuids.push(req.data.uuid);
    if (failing[target]) { calls.push(`reply:${target}:failed`); throw failing[target]!(); }
    if (withdrawn.includes(target)) { calls.push(`reply:${target}:withdrawn`); throw gone(); }
    calls.push(`reply:${target}${req.data.reply_in_thread ? ':in-thread' : ''}:${req.data.msg_type}`);
    return { data: { message_id: `om_sent_${++sent}` } };
  };
  channel.rawClient.im.v1.message.create = async (req: any) => { calls.push(`create:${req.data.msg_type}`); return { data: { message_id: `om_sent_${++sent}` } }; };
  channel.rawClient.im.v1.messageReaction = { create: async () => ({ data: {} }), delete: async () => ({}), list: async () => ({ data: { items: [] } }) };
  const transport = createSdkLarkTransport(channel, channel.rawClient, {});
  const latestMessageTracker = new LatestMessageTracker();
  const botMessageTracker = new BotMessageTracker();
  return { deps: { client: channel.rawClient, transport, latestMessageTracker, botMessageTracker }, calls, uuids, latestMessageTracker, botMessageTracker };
}

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const original = console.error;
  console.error = () => {};
  try { return await run(); } finally { console.error = original; }
}

test('an answer to a message withdrawn inside a thread is hung on the thread\'s first message', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer' }));

  assert.equal(result.isError, undefined);
  assert.equal(result.skippedReason, undefined);
  assert.equal(result.sentCount, 1);
  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:in-thread:text'], 'stays in the thread, nothing is posted to the chat');
});

test('the first message of a thread is known long after the message that named it', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn']);
  const anHourAgo = Date.now() - 60 * 60 * 1000;
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: anHourAgo });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer to a long task' }));

  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:in-thread:text']);
});

test('a quote-reply outside any thread is not a thread: its answer goes to the chat as before', async () => {
  // Without a thread, the conversation goes by the message that was first quoted. Hanging the answer
  // on that message "in its thread" would open a thread far up the history and hide the answer in it.
  const { deps, calls } = setup(['om_withdrawn']);

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'om_first_quoted', text: 'the answer' }));

  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'create:text']);
});

test('when the first message is gone too, the answer hangs on what the bot last said in the thread', async () => {
  const { deps, calls, latestMessageTracker, botMessageTracker } = setup(['om_withdrawn', 'om_root']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });
  botMessageTracker.add('om_bot_elsewhere', { chatId: 'oc_group', threadId: 'omt_other' });
  botMessageTracker.add('om_bot_old', { chatId: 'oc_group', threadId: 'omt_topic' });
  botMessageTracker.add('om_bot_new', { chatId: 'oc_group', threadId: 'omt_topic' });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer' }));

  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:withdrawn', 'reply:om_bot_new:in-thread:text']);
});

test('a thread that was opened by the withdrawn message has the bot\'s own messages left', async () => {
  const { deps, calls, latestMessageTracker, botMessageTracker } = setup(['om_first']);
  // The first message of a topic names no other message as its root.
  latestMessageTracker.record('oc_group', { messageId: 'om_first', threadId: 'omt_topic', timestamp: Date.now() });
  botMessageTracker.add('om_progress_card', { chatId: 'oc_group', threadId: 'omt_topic' });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_first', thread_id: 'omt_topic', text: 'the answer' }));

  assert.deepEqual(calls, ['reply:om_first:withdrawn', 'reply:om_progress_card:in-thread:text']);
});

test('when nothing in the thread takes an answer any more it is posted in the chat, as outside a thread', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn', 'om_root']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer' }));

  assert.equal(result.isError, undefined);
  assert.equal(result.sentCount, 1);
  assert.equal(calls.at(-1), 'create:text');
  assert.equal(calls.filter((call) => call.endsWith(':text')).length, 1, 'posted once');
});

test('the pieces that follow go straight to the message the first one found', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'first' }));
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'second' }));

  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:in-thread:text', 'reply:om_root:in-thread:text']);
});

test('a card that is sent as it stands stays in the thread the same way', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, {
    chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: '', routing: 'standalone',
    rawMessage: { msgType: 'interactive', content: '{"schema":"2.0"}' },
  }));

  assert.equal(result.sentCount, 1);
  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:in-thread:interactive']);
});

test('a failure that is not a withdrawn message is not answered by trying the next message', async () => {
  const { deps, calls, latestMessageTracker } = setup([]);
  latestMessageTracker.record('oc_group', { messageId: 'om_question', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });
  (deps.client as any).im.v1.message.reply = async (req: any) => {
    calls.push(`reply:${req.path.message_id}:refused`);
    throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 230002, msg: 'Bot/User can NOT be out of the chat.' } } });
  };

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_question', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }).catch((err) => ({ thrown: err })));

  assert.ok('thrown' in result || (result as any).isError, 'the failure is reported');
  assert.deepEqual([...new Set(calls)], ['reply:om_question:refused']);
});

test('an answer in a thread whose question is still there is sent exactly as before', async () => {
  const { deps, calls, latestMessageTracker } = setup([]);
  latestMessageTracker.record('oc_group', { messageId: 'om_question', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_question', thread_id: 'omt_topic', text: 'the answer' }));

  // A reply to a message inside a thread lands in that thread without being told to.
  assert.deepEqual(calls, ['reply:om_question:text']);
});

test('a message that arrives in a thread leaves behind which message the thread started from', async () => {
  const { prepareInboundTurn } = await import('../../src/infra/lark/inbound-turn-pipeline.js');
  const { AckReactionTracker } = await import('../../src/infra/lark/ack-reactions.js');
  const latestMessageTracker = new LatestMessageTracker();
  const transport = { addReaction: async () => 'r_1', removeReaction: async () => {}, fetchMessage: async () => null } as any;
  const deps = { latestMessageTracker, ackReactions: new AckReactionTracker(), larkTransport: transport, chatTypeCache: { set: () => {} } };
  const base = { chatId: 'oc_group', chatType: 'group', senderId: 'ou_a', text: 'hello', messageType: 'text', rawContent: '{}' } as const;

  await prepareInboundTurn({ ...base, messageId: 'om_reply', threadId: 'omt_topic', rootMessageId: 'om_root' }, deps, { resources: [] });
  assert.equal(latestMessageTracker.threadRoot('oc_group', 'omt_topic'), 'om_root');

  // The message that opens a topic names no root: it is the root.
  await prepareInboundTurn({ ...base, messageId: 'om_opening', threadId: 'omt_new' }, deps, { resources: [] });
  assert.equal(latestMessageTracker.threadRoot('oc_group', 'omt_new'), 'om_opening');
  // A later message that names none either does not take its place.
  await prepareInboundTurn({ ...base, messageId: 'om_later', threadId: 'omt_new' }, deps, { resources: [] });
  assert.equal(latestMessageTracker.threadRoot('oc_group', 'omt_new'), 'om_opening');

  assert.equal(latestMessageTracker.threadRoot('oc_group', 'omt_unknown'), undefined);
  assert.equal(latestMessageTracker.threadRoot('oc_other', 'omt_topic'), undefined);
});

test('the threads whose first message is remembered are bounded', () => {
  const tracker = new LatestMessageTracker(10 * 60 * 1000, 3);
  for (let i = 0; i < 5; i++) tracker.record('oc_group', { messageId: `om_${i}`, threadId: `omt_${i}`, rootMessageId: `om_root_${i}`, timestamp: Date.now() });
  assert.equal(tracker.threadRoot('oc_group', 'omt_0'), undefined);
  assert.equal(tracker.threadRoot('oc_group', 'omt_4'), 'om_root_4');
});

const refusal = (code: number, msg: string, status = 400) => () => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { code, msg } } });

test('a question that is gone in another way is answered in the thread too', async () => {
  for (const failing of [refusal(230017, 'gone'), refusal(230020, 'gone'), () => Object.assign(new Error('Request failed with status code 404'), { response: { status: 404, data: {} } }), () => Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { msg: 'The message was withdrawn.' } } })]) {
    const { deps, calls, latestMessageTracker } = setup([], { om_question: failing });
    latestMessageTracker.record('oc_group', { messageId: 'om_question', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

    const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_question', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }));

    assert.equal(result.sentCount, 1);
    assert.equal(calls.at(-1), 'reply:om_root:in-thread:text', calls.join(' '));
  }
});

test('a message of the thread that refuses the answer for a reason of its own is passed over', async () => {
  const { deps, calls, latestMessageTracker, botMessageTracker } = setup(['om_withdrawn'], { om_root: refusal(230054, 'This message type does not support replies.') });
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });
  botMessageTracker.add('om_bot', { chatId: 'oc_group', threadId: 'omt_topic' });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }));

  assert.equal(result.sentCount, 1);
  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:failed', 'reply:om_bot:in-thread:text']);
});

test('when every other message of the thread refuses, the answer still arrives, in the chat', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn'], { om_root: refusal(230054, 'This message type does not support replies.') });
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }));

  assert.equal(result.isError, undefined);
  assert.equal(result.sentCount, 1);
  assert.equal(calls.at(-1), 'create:text');
});

test('a connection failure while hanging the answer elsewhere is reported: the answer may have arrived', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn'], { om_root: () => Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) });
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }).catch((err) => ({ thrown: err })));

  assert.ok('thrown' in result || (result as any).isError, 'the failure is reported');
  assert.ok(!calls.some((call) => call.startsWith('create')), 'nothing is posted a second time somewhere else');
});

test('what had to go to the chat is not taken for part of the thread afterwards', async () => {
  const { deps, calls, latestMessageTracker, botMessageTracker } = setup(['om_withdrawn', 'om_root']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const first = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'first' }));
  const landed = first.messageIds![0]!;
  assert.equal(botMessageTracker.get(landed)?.threadId, undefined, 'it is in the chat, not in the thread');
  calls.length = 0;

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'second' }));

  assert.ok(!calls.some((call) => call.startsWith(`reply:${landed}`)), `no thread is opened under the bot's own message: ${calls.join(' ')}`);
  assert.equal(calls.at(-1), 'create:text');
  assert.ok(calls.filter((call) => call.startsWith('reply:')).length <= 1, `the messages that are gone are not all asked again: ${calls.join(' ')}`);
});

test('a long answer to a withdrawn message that opened its topic goes to the chat in all its pieces', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_opening']);
  latestMessageTracker.record('oc_group', { messageId: 'om_opening', threadId: 'omt_topic', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_opening', thread_id: 'omt_topic', text: `${'a'.repeat(3900)}\n\n${'b'.repeat(3900)}` }));

  assert.equal(result.sentCount, 2);
  assert.deepEqual(calls.filter((call) => !call.endsWith(':withdrawn')), ['create:text', 'create:text'], calls.join(' '));
});

test('a long answer in a thread whose question was withdrawn stays in the thread in all its pieces', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn']);
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: `${'a'.repeat(3900)}\n\n${'b'.repeat(3900)}` }));

  assert.equal(result.sentCount, 2);
  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:in-thread:text', 'reply:om_root:in-thread:text']);
});

test('a send that must not be repeated keeps its key, and the message that stands in gets one of its own', async () => {
  const run = async () => {
    const { deps, uuids, latestMessageTracker } = setup(['om_withdrawn']);
    latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });
    await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the report', idempotencyKey: 'job-7:report' }));
    return uuids;
  };
  const [first, second] = [await run(), await run()];
  assert.equal(first.length, 2);
  assert.ok(first[0] && first[1] && first[0] !== first[1], 'a key that was refused once is not offered again for another message');
  assert.deepEqual(first, second, 'the same send has the same keys every time');
});
