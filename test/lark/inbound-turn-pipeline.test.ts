// Ported from codex-lark-plugin v2.22.0: scripts/inbound-turn-pipeline-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AckReactionTracker } from '../../src/infra/lark/ack-reactions.js';
import { prepareInboundTurn } from '../../src/infra/lark/inbound-turn-pipeline.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';

test('inbound-turn-pipeline smoke', async () => {
function waitTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const latestRecords: any[] = [];
const chatTypes = new Map<string, 'p2p' | 'group'>();
const reactionCalls: Array<{ messageId: string; emoji: string }> = [];
const transport = {
  addReaction: async (messageId: string, emoji: string) => {
    reactionCalls.push({ messageId, emoji });
    return `reaction_${messageId}`;
  },
  removeReaction: async () => {},
  fetchMessageText: async () => null,
  fetchMessageContext: async () => null,
  downloadResource: async () => Buffer.from('unused'),
} as any;

const sdkMessage: LarkMessage = {
  messageId: 'om_sdk_pipeline',
  chatId: 'oc_sdk_pipeline',
  chatType: 'p2p',
  senderId: 'ou_sender',
  text: 'hello sdk',
  messageType: 'text',
  rawContent: '{}',
};
const sdkAck = new AckReactionTracker();
await prepareInboundTurn(sdkMessage, {
  latestMessageTracker: { record: (chatId, msg) => latestRecords.push({ chatId, ...msg }) },
  ackReactions: sdkAck,
  larkTransport: transport,
  chatTypeCache: { set: (chatId, chatType) => chatTypes.set(chatId, chatType) },
}, {
  resources: [],
});
await waitTick();
assert.equal(latestRecords.at(-1)?.messageId, 'om_sdk_pipeline');
assert.equal(sdkAck.hasRecentInbound('om_sdk_pipeline'), true);
assert.equal(sdkAck.activeCount, 1);
assert.deepEqual(reactionCalls.at(-1), { messageId: 'om_sdk_pipeline', emoji: 'Typing' });
assert.equal(chatTypes.get('oc_sdk_pipeline'), 'p2p');

const groupMessage: LarkMessage = {
  messageId: 'om_group_pipeline',
  chatId: 'oc_group_pipeline',
  chatType: 'group',
  senderId: 'ou_sender',
  text: 'hello group',
  messageType: 'text',
  threadId: 'omt_group',
  rawContent: '{}',
};
const groupAck = new AckReactionTracker();
await prepareInboundTurn(groupMessage, {
  latestMessageTracker: { record: (chatId, msg) => latestRecords.push({ chatId, ...msg }) },
  ackReactions: groupAck,
  larkTransport: transport,
  chatTypeCache: { set: (chatId, chatType) => chatTypes.set(chatId, chatType) },
}, {
  resources: [],
});
await waitTick();
assert.equal(latestRecords.at(-1)?.threadId, 'omt_group');
assert.equal(groupAck.hasRecentInbound('om_group_pipeline'), true);
assert.equal(chatTypes.get('oc_group_pipeline'), 'group');

// Dropped: the four quoted-cronjob cases (quotedCronJobId from job thread ids, persisted cron message origins,
// topic-reply origin lookup, fail-closed lookup) — cron message origins are not part of the ported set.
});
