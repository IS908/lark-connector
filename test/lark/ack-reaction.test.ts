// Ported from codex-lark-plugin v2.22.0: scripts/ack-reaction-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AckReactionTracker, revokeAllAckReactionsWithTransport } from '../../src/infra/lark/ack-reactions.js';
import { LarkChannel } from '../../src/infra/lark/channel.js';
import { sendFeishuReply } from '../../src/infra/lark/reply-sender.js';
import { IdentitySession } from '../../src/infra/lark/identity-session.js';
import { appConfig } from '../../src/config.js';
import { accessControlStore } from '../../src/infra/lark/runtime-access-control.js';

test('ack-reaction smoke', async () => {
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

const tracker = new AckReactionTracker({
  recentInboundTtlMs: 100,
  pendingRevokeTtlMs: 100,
  maxTrackedMessages: 10,
});

// 1. Revoke-before-set races are closed by deleting the late ack immediately.
tracker.recordInbound('om_race', 0);
assert.equal(tracker.markSatisfied('om_race', 10), null);
assert.equal(tracker.hasPendingRevoke('om_race', 20), true);
const lateStore = tracker.storeReaction('om_race', 'reaction_late', 30);
assert.equal(lateStore.action, 'delete-now');
assert.deepEqual(
  lateStore.action === 'delete-now' ? lateStore.reaction : null,
  { messageId: 'om_race', reactionId: 'reaction_late' },
);
assert.equal(tracker.activeCount, 0);
assert.equal(tracker.pendingCount, 0);

// 2. Non-inbound and stale ids cannot fill the pending-revoke set.
tracker.markSatisfied('om_never_seen', 40);
assert.equal(tracker.hasPendingRevoke('om_never_seen', 40), false);
tracker.recordInbound('om_stale', 0);
tracker.markSatisfied('om_stale', 2_000);
assert.equal(tracker.hasPendingRevoke('om_stale', 2_000), false);

// 3. Active ack handles survive inbound TTL cleanup so long-running turns can revoke them.
tracker.recordInbound('om_active_after_ttl', 0);
tracker.storeReaction('om_active_after_ttl', 'reaction_after_ttl', 10);
assert.deepEqual(tracker.markSatisfied('om_active_after_ttl', 2_000), {
  messageId: 'om_active_after_ttl',
  reactionId: 'reaction_after_ttl',
});

// 4. Active ack handles are not evicted when recent inbound capacity trims markers.
const cappedTracker = new AckReactionTracker({ maxTrackedMessages: 1 });
cappedTracker.recordInbound('om_active_trimmed');
cappedTracker.storeReaction('om_active_trimmed', 'reaction_active_trimmed');
cappedTracker.recordInbound('om_newer_marker');
assert.deepEqual(cappedTracker.markSatisfied('om_active_trimmed'), {
  messageId: 'om_active_trimmed',
  reactionId: 'reaction_active_trimmed',
});

// 5. Bulk revoke attempts every active ack even when one delete fails.
tracker.clear();
tracker.recordInbound('om_bulk_1');
tracker.recordInbound('om_bulk_2');
tracker.storeReaction('om_bulk_1', 'reaction_bulk_1');
tracker.storeReaction('om_bulk_2', 'reaction_bulk_2');
const bulkDeletes: any[] = [];
const bulkTransport = {
  removeReaction: async (messageId: string, reactionId: string) => {
    bulkDeletes.push({ messageId, reactionId });
    if (bulkDeletes.length === 1) throw new Error('simulated delete failure');
  },
};
revokeAllAckReactionsWithTransport(bulkTransport as any, tracker, 'ack_smoke.bulk');
await flushMicrotasks();
assert.equal(bulkDeletes.length, 2);
assert.equal(tracker.activeCount, 0);

// 6. Ack create failures do not leave active/pending ack state or block delivery.
{
  const originalAccessControl = accessControlStore.snapshot();
  accessControlStore.replaceForTest();
  const channel = new LarkChannel();
  let delivered = 0;
  try {
    channel.setIdentitySession(new IdentitySession(() => null));
    channel.setMessageHandler(async () => {
      delivered++;
    });
    (channel as any).nameCache.set('ou_ack_create_fail', 'Ack Tester');
    (channel as any).client = {
      im: {
        v1: {
          messageReaction: {
            create: async () => {
              throw new Error('simulated ack create failure');
            },
            delete: async () => ({}),
          },
        },
      },
    };
    channel.getLarkTransport();

    await channel.handleSdkMessageEvent({
      messageId: 'om_ack_create_fail',
      chatId: 'oc_ack_create_fail',
      chatType: 'p2p',
      senderId: 'ou_ack_create_fail',
      content: 'hello',
      rawContentType: 'text',
      mentionedBot: false,
      mentionAll: false,
      mentions: [],
      resources: [],
      createTime: Date.now(),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flushMicrotasks();
    assert.equal(delivered, 1);
    assert.equal(channel.getAckReactions().activeCount, 0);
    assert.equal(channel.getAckReactions().pendingCount, 0);
  } finally {
    accessControlStore.replaceForTest(originalAccessControl);
  }
}

// 7. A partial multi-chunk reply still revokes ack after the first visible send.
{
  const originalLimit = appConfig.textChunkLimit;
  (appConfig as { textChunkLimit: number }).textChunkLimit = 5;
  try {
    const calls: any[] = [];
    const ackReactions = new AckReactionTracker({ maxTrackedMessages: 10 });
    ackReactions.recordInbound('om_partial_reply');
    ackReactions.storeReaction('om_partial_reply', 'reaction_partial_reply');
    const client = {
      im: {
        v1: {
          message: {
            reply: async (args: any) => {
              calls.push({ method: 'message.reply', args });
              return { data: { message_id: 'om_first_visible_reply' } };
            },
            create: async (args: any) => {
              calls.push({ method: 'message.create', args });
              throw new Error('simulated follow-up failure');
            },
          },
          messageReaction: {
            delete: async (args: any) => {
              calls.push({ method: 'reaction.delete', args });
              return {};
            },
          },
        },
      },
    };
    await assert.rejects(
      sendFeishuReply(
        { client: client as any, ackReactions },
        {
          chat_id: 'oc_partial_reply',
          reply_to: 'om_partial_reply',
          text: 'abcdefghijklmno',
        },
      ),
      /simulated follow-up failure/,
    );
    await flushMicrotasks();
    assert.equal(calls.filter((c) => c.method === 'message.reply').length, 1);
    assert.equal(calls.filter((c) => c.method === 'message.create').length, 1);
    assert.equal(calls.filter((c) => c.method === 'reaction.delete').length, 1);
    assert.equal(ackReactions.activeCount, 0);
  } finally {
    (appConfig as { textChunkLimit: number }).textChunkLimit = originalLimit;
  }
}

// Dropped: cases 8 (`react` tool revokes the ack) and 9 (`download_attachment` tool revokes the ack) —
// the MCP tool layer is not part of the ported set.
});
