import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  filterBufferedMessagesAfterBoundary,
  filterParentContentAfterBoundary,
  type ConversationBoundary,
} from '../../src/infra/memory/boundary.js';
import type { BufferedMessage } from '../../src/infra/memory/buffer.js';

const CUTOFF = 1_781_744_460_000;
const boundary: ConversationBoundary = { generation: 2, cutoffMessageId: 'om_cut', cutoffTimestampMs: CUTOFF };

function buffered(messageId: string | undefined, extra: Partial<BufferedMessage>): BufferedMessage {
  return { role: 'user', senderId: 'ou_a', text: messageId ?? 'no id', timestamp: '', ...(messageId ? { messageId } : {}), ...extra };
}
const ids = (messages: BufferedMessage[]): string[] => messages.map((m) => m.text);

test('buffered messages at or before the cutoff are left out', () => {
  const messages = [
    buffered('om_before', { timestampMs: CUTOFF - 1 }),
    buffered('om_at', { timestampMs: CUTOFF }),
    buffered('om_cut', { timestampMs: CUTOFF + 5 }),             // the cutoff message itself, whatever its time
    buffered('om_after', { timestampMs: CUTOFF + 1 }),
    buffered('om_text_after', { timestamp: new Date(CUTOFF + 1000).toISOString() }),
    buffered('om_text_before', { timestamp: new Date(CUTOFF - 1000).toISOString() }),
    buffered('om_no_time', { timestamp: 'not a date' }),         // cannot be placed: left out
    buffered(undefined, { timestampMs: CUTOFF + 2 }),
  ];
  assert.deepEqual(ids(filterBufferedMessagesAfterBoundary(messages, boundary)), ['om_after', 'om_text_after', 'no id']);
});

test('no boundary returns the same messages', () => {
  const messages = [buffered('om_a', { timestampMs: 1 })];
  assert.equal(filterBufferedMessagesAfterBoundary(messages, null), messages);
  assert.equal(filterBufferedMessagesAfterBoundary(messages, undefined), messages);
});

test('a boundary without a cutoff time leaves out only the cutoff message', () => {
  const messages = [
    buffered('om_old', { timestampMs: 1 }),
    buffered('om_cut', { timestampMs: 2 }),
    buffered('om_no_time', { timestamp: 'not a date' }),
  ];
  assert.deepEqual(ids(filterBufferedMessagesAfterBoundary(messages, { generation: 0 })), ['om_old', 'om_cut', 'om_no_time']);
  assert.deepEqual(ids(filterBufferedMessagesAfterBoundary(messages, { generation: 1, cutoffMessageId: 'om_cut' })), ['om_old', 'om_no_time']);
  assert.deepEqual(
    ids(filterBufferedMessagesAfterBoundary(messages, { generation: 1, cutoffMessageId: 'om_cut', cutoffTimestampMs: Number.NaN })),
    ['om_old', 'om_no_time'],
    'a cutoff time that is not a number counts as absent',
  );
});

test('a cutoff time without a cutoff message id filters by time alone', () => {
  const messages = [buffered('om_old', { timestampMs: CUTOFF - 1 }), buffered('om_new', { timestampMs: CUTOFF + 1 })];
  assert.deepEqual(ids(filterBufferedMessagesAfterBoundary(messages, { generation: 1, cutoffTimestampMs: CUTOFF })), ['om_new']);
});

const block = (id: string, timestampMs: number, body: string): string => [
  'kind: lark_message', `message_id: ${id}`, 'msg_type: text', `timestamp_ms: ${timestampMs}`, 'hydration_status: success', 'content:', body,
].join('\n');

test('quoted blocks from before the cutoff are replaced by a stub that keeps the message id', () => {
  const parent = [block('om_old', CUTOFF - 1, 'OLD_BODY'), block('om_new', CUTOFF + 1, 'NEW_BODY'), block('om_cut', CUTOFF + 9, 'CUT_BODY')].join('\n---\n');
  const filtered = filterParentContentAfterBoundary(parent, boundary)!;
  const blocks = filtered.split('\n---\n');
  assert.equal(blocks.length, 3);
  assert.equal(blocks[0], [
    'kind: lark_message', 'message_id: om_old', 'hydration_status: omitted', 'reason: before_conversation_boundary',
    'generation: 2', 'cutoff_message_id: om_cut', `cutoff_timestamp_ms: ${CUTOFF}`,
  ].join('\n'));
  assert.equal(blocks[1], block('om_new', CUTOFF + 1, 'NEW_BODY'));
  assert.match(blocks[2], /message_id: om_cut\nhydration_status: omitted/);
  assert.doesNotMatch(filtered, /OLD_BODY|CUT_BODY/);
});

test('quoted content passes through without a boundary, and the stub omits cutoff fields the boundary lacks', () => {
  const parent = block('om_old', 5, 'OLD_BODY');
  assert.equal(filterParentContentAfterBoundary(parent, null), parent);
  assert.equal(filterParentContentAfterBoundary(undefined, boundary), undefined);
  assert.equal(filterParentContentAfterBoundary('', boundary), '');
  assert.equal(filterParentContentAfterBoundary(parent, { generation: 0 }), parent);
  assert.equal(
    filterParentContentAfterBoundary(parent, { generation: 4, cutoffMessageId: 'om_old' }),
    ['kind: lark_message', 'message_id: om_old', 'hydration_status: omitted', 'reason: before_conversation_boundary', 'generation: 4', 'cutoff_message_id: om_old'].join('\n'),
  );
  assert.equal(
    filterParentContentAfterBoundary('free text without metadata', { generation: 4, cutoffTimestampMs: CUTOFF }),
    ['kind: lark_message', 'hydration_status: omitted', 'reason: before_conversation_boundary', 'generation: 4', `cutoff_timestamp_ms: ${CUTOFF}`].join('\n'),
    'a quoted block whose time is unknown is left out once a cutoff time exists',
  );
});
