// A group message that did not mention the bot is not acknowledged on receipt: nobody knows yet
// whether it will be answered. It is acknowledged later, if the agent gets to work on it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AckReactionTracker } from '../../src/infra/lark/ack-reactions.js';
import { acknowledgeInboundMessage, prepareInboundTurn } from '../../src/infra/lark/inbound-turn-pipeline.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';

function setup() {
  const added: Array<{ messageId: string; emoji: string }> = [];
  const removed: string[] = [];
  const transport = {
    addReaction: async (messageId: string, emoji: string) => { added.push({ messageId, emoji }); return `r_${added.length}`; },
    removeReaction: async (_messageId: string, reactionId: string) => { removed.push(reactionId); },
    fetchMessage: async () => null,
  } as any;
  const ackReactions = new AckReactionTracker();
  const deps = { latestMessageTracker: { record: () => {} }, ackReactions, larkTransport: transport, chatTypeCache: { set: () => {} } };
  return { added, removed, ackReactions, deps };
}
const message = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: 'om_1', chatId: 'oc_group', chatType: 'group', senderId: 'ou_a', text: 'hello', messageType: 'text', rawContent: '{}', ...over,
});
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

test('a group message that mentions the bot, and a direct message, are acknowledged when they arrive', async () => {
  const group = setup();
  await prepareInboundTurn(message(), group.deps, { resources: [] });
  await settle();
  assert.equal(group.added.length, 1);

  const direct = setup();
  await prepareInboundTurn(message({ chatType: 'p2p', chatId: 'oc_p2p' }), direct.deps, { resources: [] });
  await settle();
  assert.deepEqual(direct.added.map((a) => a.emoji), ['Typing']);
});

test('a group message that did not mention the bot is not acknowledged when it arrives', async () => {
  const { added, ackReactions, deps } = setup();
  await prepareInboundTurn(message({ unmentionedGroupTrigger: true }), deps, { resources: [] });
  await settle();
  assert.deepEqual(added, []);
  assert.equal(ackReactions.activeCount, 0);
});

test('it is acknowledged later on request, and that reaction is tracked like any other, so it can be taken back', async () => {
  const { added, ackReactions, deps } = setup();
  const m = message({ unmentionedGroupTrigger: true });
  await prepareInboundTurn(m, deps, { resources: [] });
  acknowledgeInboundMessage(m, deps);
  await settle();

  assert.equal(added.length, 1);
  assert.equal(added[0]!.messageId, 'om_1');
  assert.equal(ackReactions.activeCount, 1);
});

test('a late acknowledgement is tracked even when the message arrived long ago', async () => {
  const { ackReactions, deps } = setup();
  const m = message({ unmentionedGroupTrigger: true, messageId: 'om_old' });
  // Never seen by this tracker, as a message would look once its place among the recent ones has expired.
  acknowledgeInboundMessage(m, deps);
  await settle();
  assert.equal(ackReactions.activeCount, 1, 'an untracked reaction would stay on the message for good');
});
