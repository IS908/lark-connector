// Ported from codex-lark-plugin v2.22.0: scripts/reaction-router-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  routeReactionEvent,
  type ReactionRouteDecision,
} from '../../src/infra/lark/reaction-router.js';

test('reaction-router smoke', async () => {
const trackedMessages = new Map<string, { chatId?: string }>([
  ['om_allowed', { chatId: 'oc_allowed' }],
  ['om_denied', { chatId: 'oc_denied' }],
  ['om_missing_chat', {}],
]);
const tracker = {
  get: (messageId: string) => trackedMessages.get(messageId),
};

const logs: string[] = [];
const passesWhitelist = (senderId: string, chatId: string) =>
  senderId === 'ou_allowed' && chatId === 'oc_allowed';
const debugLog = (line: string) => logs.push(line);

function route(event: {
  messageId: string;
  emojiType?: string;
  operatorId?: string;
  isBotSelfReaction?: boolean;
}): ReactionRouteDecision {
  return routeReactionEvent({
    event,
    botMessageTracker: tracker,
    passesWhitelist,
    debugLog,
    logPrefix: '[reaction-router-smoke]',
  });
}

assert.deepEqual(
  route({ messageId: 'om_allowed', emojiType: 'MeMeMe', operatorId: 'ou_allowed', isBotSelfReaction: true }),
  { action: 'ignored', reason: 'bot-self' },
);
assert.deepEqual(
  route({ messageId: 'om_unknown', emojiType: 'OK', operatorId: 'ou_allowed' }),
  { action: 'ignored', reason: 'untracked-message' },
);
assert.deepEqual(
  route({ messageId: 'om_denied', emojiType: 'OK', operatorId: 'ou_allowed' }),
  { action: 'ignored', reason: 'whitelist-denied' },
);
assert.deepEqual(
  route({ messageId: 'om_missing_chat', emojiType: 'OK', operatorId: 'ou_allowed' }),
  { action: 'ignored', reason: 'missing-chat' },
);
const delivered = route({ messageId: 'om_allowed', emojiType: 'OK', operatorId: 'ou_allowed' });
assert.equal(delivered.action, 'deliver');
assert.equal(delivered.reason, 'user-reaction');
if (delivered.action !== 'deliver') {
  throw new Error('expected deliver action');
}
assert.deepEqual(delivered.event, {
  messageId: 'om_allowed',
  emojiType: 'OK',
  operatorId: 'ou_allowed',
});
assert.deepEqual(delivered.trackedMessage, { chatId: 'oc_allowed' });

assert.ok(
  logs.some((line) => line.includes('Reaction from ou_allowed rejected by whitelist')),
  'whitelist rejection should be logged',
);
assert.ok(
  logs.some((line) => line.includes('Routing user reaction OK on bot message om_allowed')),
  'allowed tracked reaction should reach delivery log path',
);
});
