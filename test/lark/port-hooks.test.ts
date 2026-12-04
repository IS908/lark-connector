// Covers the seams this port added in place of removed reference modules:
// LarkChannel hooks (conversation buffer / memory enrichment), ReplySenderDeps.onBotReply,
// and mergeFooter (replacing the reference's runtime-metrics footer merge).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { LarkChannel } from '../../src/infra/lark/channel.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { mergeFooter, sendFeishuReply } from '../../src/infra/lark/reply-sender.js';

function sdkMessage(messageId: string, content: string): NormalizedMessage {
  return {
    messageId,
    chatId: 'oc_hooks',
    chatType: 'p2p',
    senderId: 'ou_hooks_sender',
    content,
    rawContentType: 'text',
    mentionedBot: false,
    mentionAll: false,
    mentions: [],
    resources: [],
    createTime: Date.now(),
  } as unknown as NormalizedMessage;
}

function quietChannel(hooks?: ConstructorParameters<typeof LarkChannel>[0]): LarkChannel {
  const channel = new LarkChannel(hooks);
  (channel.getClient() as any).im.v1.messageReaction.create = async () => ({ data: { reaction_id: 'r_hooks' } });
  return channel;
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(predicate(), true, 'condition not reached in time');
}

test('channel hooks: record, then enrich, then the handler gets the enriched message', async () => {
  const order: string[] = [];
  const handled: LarkMessage[] = [];
  const channel = quietChannel({
    onUserMessageRecorded: (message) => { order.push(`recorded:${message.text}`); },
    enrichMessage: async (message) => {
      order.push(`enrich:${message.text}`);
      return { ...message, text: `[memory]\n${message.text}` };
    },
  });
  channel.setMessageHandler(async (message) => {
    order.push(`handler:${message.text}`);
    handled.push(message);
  });

  await channel.handleSdkMessageEvent(sdkMessage('om_hooks_1', 'hello'));
  await until(() => handled.length === 1);

  assert.deepEqual(order, ['recorded:hello', 'enrich:hello', 'handler:[memory]\nhello']);
  assert.equal(handled[0].currentUserText, 'hello', 'the unenriched text stays available to the handler');
  assert.equal(handled[0].messageId, 'om_hooks_1');
});

test('channel hooks are skipped for messages the control handler consumed', async () => {
  const recorded: string[] = [];
  const handled: string[] = [];
  const controlled: string[] = [];
  const channel = quietChannel({
    onUserMessageRecorded: (message) => { recorded.push(message.messageId); },
    enrichMessage: async (message) => { recorded.push(`enrich:${message.messageId}`); return message; },
  });
  channel.setControlMessageHandler(async (message) => {
    controlled.push(message.messageId);
    return message.text.startsWith('/');
  });
  channel.setMessageHandler(async (message) => { handled.push(message.messageId); });

  await channel.handleSdkMessageEvent(sdkMessage('om_hooks_cmd', '/new'));
  await channel.handleSdkMessageEvent(sdkMessage('om_hooks_text', 'plain'));
  await until(() => handled.length === 1);

  assert.deepEqual(controlled, ['om_hooks_cmd', 'om_hooks_text']);
  assert.deepEqual(recorded, ['om_hooks_text', 'enrich:om_hooks_text']);
  assert.deepEqual(handled, ['om_hooks_text']);
});

test('channel without hooks passes the message straight to the handler', async () => {
  const handled: LarkMessage[] = [];
  const channel = quietChannel();
  channel.setMessageHandler(async (message) => { handled.push(message); });

  await channel.handleSdkMessageEvent(sdkMessage('om_hooks_plain', 'no hooks'));
  await until(() => handled.length === 1);

  assert.equal(handled[0].text, 'no hooks');
});

test('onBotReply fires once per reply with the full text, chat and thread', async () => {
  const replies: Array<{ chatId: string; threadId: string | undefined; text: string }> = [];
  const longText = 'x'.repeat(900);
  const transport = { sendMessage: async () => ({ messageId: 'om_bot' }) } as any;
  const deps = {
    client: {} as any,
    transport,
    onBotReply: (chatId: string, threadId: string | undefined, text: string) => { replies.push({ chatId, threadId, text }); },
  };

  await sendFeishuReply(deps, { chat_id: 'oc_reply', thread_id: 'omt_1', reply_to: 'om_user', text: longText, format: 'text' });
  await sendFeishuReply(deps, { chat_id: 'oc_reply', text: 'second' });

  assert.deepEqual(replies, [
    { chatId: 'oc_reply', threadId: 'omt_1', text: longText },
    { chatId: 'oc_reply', threadId: undefined, text: 'second' },
  ]);
});

test('onBotReply is not called when nothing was sent', async () => {
  let called = 0;
  const result = await sendFeishuReply(
    { client: {} as any, transport: { sendMessage: async () => ({}) } as any, onBotReply: () => { called++; } },
    { chat_id: 'oc_reply', text: 'ignored', reply_to: 'flush-123' },
  );
  assert.equal(result.sentCount, 0);
  assert.equal(called, 0);
});

test('mergeFooter joins both parts with a middle dot and tolerates missing parts', () => {
  assert.equal(mergeFooter('took 3s', 'Agent X · default · in 10 / out 20'), 'took 3s · Agent X · default · in 10 / out 20');
  assert.equal(mergeFooter('took 3s', undefined), 'took 3s');
  assert.equal(mergeFooter(undefined, 'runtime'), 'runtime');
  assert.equal(mergeFooter('  ', ' runtime '), 'runtime');
  assert.equal(mergeFooter(undefined, undefined), undefined);
  assert.equal(mergeFooter('', ''), undefined);
});

test('generated cards carry the merged footer', async () => {
  const sent: any[] = [];
  await sendFeishuReply(
    { client: {} as any, transport: { sendMessage: async (request: any) => { sent.push(request); return { messageId: 'om_card' }; } } as any },
    { chat_id: 'oc_footer', text: 'body', format: 'card', footer: 'biz', runtimeFooter: 'Agent X · default · in 1 / out 2' },
  );
  assert.equal(sent.length, 1);
  assert.ok('card' in sent[0].input);
  assert.ok(JSON.stringify(sent[0].input.card).includes('biz · Agent X · default · in 1 / out 2'));
});

test('interceptBeforeQueue runs before the queue, so it is not blocked by a running turn', async () => {
  const intercepted: string[] = [];
  const handled: string[] = [];
  let releaseTurn!: () => void;
  const turnRunning = new Promise<void>((resolve) => { releaseTurn = resolve; });
  const channel = quietChannel({
    interceptBeforeQueue: async (message) => {
      if (!message.text.startsWith('/')) return false;
      intercepted.push(message.text);
      return true;
    },
  });
  channel.setMessageHandler(async (message) => {
    handled.push(`start:${message.text}`);
    await turnRunning;
    handled.push(`end:${message.text}`);
  });

  await channel.handleSdkMessageEvent(sdkMessage('om_pre_1', 'long task'));
  await until(() => handled.includes('start:long task'));
  await channel.handleSdkMessageEvent(sdkMessage('om_pre_2', '/stop'));

  assert.deepEqual(intercepted, ['/stop'], 'the command was handled while the turn was still running');
  assert.deepEqual(handled, ['start:long task']);
  releaseTurn();
  await until(() => handled.includes('end:long task'));
  assert.equal(handled.some((h) => h.includes('/stop')), false, 'an intercepted message never reaches the message handler');
});

test('interceptBeforeQueue is not called for senders the allow-list rejects', async () => {
  const { accessControlStore } = await import('../../src/infra/lark/runtime-access-control.js');
  const intercepted: string[] = [];
  const channel = quietChannel({ interceptBeforeQueue: async (message) => { intercepted.push(message.senderId); return true; } });
  accessControlStore.replaceForTest({ allowed_user_ids: ['ou_someone_else'] });
  try {
    await channel.handleSdkMessageEvent(sdkMessage('om_pre_3', '/stop'));
    assert.deepEqual(intercepted, []);
    accessControlStore.replaceForTest({ allowed_user_ids: ['ou_hooks_sender'] });
    await channel.handleSdkMessageEvent(sdkMessage('om_pre_4', '/stop'));
    assert.deepEqual(intercepted, ['ou_hooks_sender']);
  } finally {
    accessControlStore.replaceForTest({});
  }
});
