// Against the real channel SDK: an answer whose question was withdrawn inside a thread. Left to
// itself the SDK posts it as a new message in the chat, outside the thread it belongs to. It has to
// stay in the thread, hung on another message there, for as long as the thread has one that takes it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import { createSdkLarkTransport } from '../../src/infra/lark/lark-transport.js';
import { BotMessageTracker, LatestMessageTracker } from '../../src/infra/lark/message-trackers.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

function setup(withdrawn: string[], failing: Record<string, () => unknown> = {}, thread: { items?: Array<{ message_id: string; deleted?: boolean }>; refused?: () => unknown } = {}) {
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
  // What Feishu says is in the thread, newest first.
  channel.rawClient.im.v1.message.list = async (req: any) => {
    calls.push(`list:${req.params.container_id_type}:${req.params.container_id}:${req.params.sort_type}`);
    if (thread.refused) throw thread.refused();
    return { code: 0, data: { items: thread.items ?? [], has_more: false } };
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
  assert.deepEqual(calls.filter((call) => !call.endsWith(':withdrawn') && !call.startsWith('list:')), ['create:text', 'create:text'], calls.join(' '));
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

test('when nothing the connector remembers takes the answer, Feishu is asked what is still in the thread', async () => {
  // What happened on 2026-12-20: the question and the message taken for the thread's first were both gone.
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn', 'om_root'], {}, {
    items: [{ message_id: 'om_withdrawn', deleted: true }, { message_id: 'om_still_there' }, { message_id: 'om_older' }, { message_id: 'om_root', deleted: true }],
  });
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer' }));

  assert.equal(result.sentCount, 1);
  assert.deepEqual(calls, ['reply:om_withdrawn:withdrawn', 'reply:om_root:withdrawn', 'list:thread:omt_topic:ByCreateTimeDesc', 'reply:om_still_there:in-thread:text']);
});

test('after a restart nothing is remembered: the thread is looked up and the answer stays in it', async () => {
  const { deps, calls } = setup(['om_opening'], {}, { items: [{ message_id: 'om_bot_before_restart' }, { message_id: 'om_opening', deleted: true }] });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_opening', thread_id: 'omt_topic', text: 'the answer' }));

  assert.deepEqual(calls, ['reply:om_opening:withdrawn', 'list:thread:omt_topic:ByCreateTimeDesc', 'reply:om_bot_before_restart:in-thread:text']);
});

test('a message Feishu still lists that refuses the answer is passed over for the next one', async () => {
  const { deps, calls } = setup(['om_opening', 'om_gone_meanwhile'], {}, { items: [{ message_id: 'om_gone_meanwhile' }, { message_id: 'om_fine' }] });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_opening', thread_id: 'omt_topic', text: 'the answer' }));

  assert.equal(calls.at(-1), 'reply:om_fine:in-thread:text');
});

test('the thread is not looked up while something the connector remembers takes the answer', async () => {
  const { deps, calls, latestMessageTracker } = setup(['om_withdrawn'], {}, { items: [{ message_id: 'om_other' }] });
  latestMessageTracker.record('oc_group', { messageId: 'om_withdrawn', threadId: 'omt_topic', rootMessageId: 'om_root', timestamp: Date.now() });

  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'omt_topic', text: 'the answer' }));
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_question_still_there', thread_id: 'omt_topic', text: 'another answer' }));

  assert.equal(calls.some((call) => call.startsWith('list:')), false);
});

test('an app that may not read the chat gets the answer in the chat as before, is told which permission is missing, and is not asked again for a while', async () => {
  const denied = () => Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: 230027, msg: 'Lack of necessary permissions' } } });
  const { deps, calls } = setup(['om_a', 'om_b'], {}, { refused: denied });
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    const first = await sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_a', thread_id: 'omt_topic', text: 'the answer' });
    assert.equal(first.sentCount, 1);
    assert.equal(calls.at(-1), 'create:text');
    await sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_b', thread_id: 'omt_topic', text: 'another' });
  } finally {
    console.error = original;
  }
  assert.equal(calls.filter((call) => call.startsWith('list:')).length, 1, 'asked once, not for every answer');
  const said = lines.filter((line) => /could not be looked up/.test(line));
  assert.equal(said.length, 1);
  assert.match(said[0]!, /code 230027/);
  assert.match(said[0]!, /im:message\.group_msg/);
});

test('a thread in which Feishu lists nothing that is still there sends the answer to the chat', async () => {
  const { deps, calls } = setup(['om_opening'], {}, { items: [{ message_id: 'om_opening', deleted: true }, { message_id: 'om_x', deleted: true }] });
  const result = await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_opening', thread_id: 'omt_topic', text: 'the answer' }));
  assert.equal(result.sentCount, 1);
  assert.deepEqual(calls, ['reply:om_opening:withdrawn', 'list:thread:omt_topic:ByCreateTimeDesc', 'create:text']);
});

test('outside a thread nothing is looked up', async () => {
  const { deps, calls } = setup(['om_withdrawn'], {}, { items: [{ message_id: 'om_other' }] });
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', text: 'the answer' }));
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_withdrawn', thread_id: 'om_first_quoted', text: 'the answer' }));
  assert.equal(calls.some((call) => call.startsWith('list:')), false);
});

test('a lookup that fails for a reason that is not about permission is tried again for the next answer', async () => {
  const busy = () => Object.assign(new Error('Request failed with status code 429'), { response: { status: 429, data: { code: 99991400, msg: 'request trigger frequency limit' } } });
  const { deps, calls } = setup(['om_a', 'om_b'], {}, { refused: busy });
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_a', thread_id: 'omt_topic', text: 'the answer', retry: { attempts: 1 } }));
  await quietly(() => sendFeishuReply(deps, { chat_id: 'oc_group', reply_to: 'om_b', thread_id: 'omt_topic', text: 'another', retry: { attempts: 1 } }));
  assert.equal(calls.filter((call) => call.startsWith('list:')).length, 2);
});
