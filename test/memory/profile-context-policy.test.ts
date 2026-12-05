import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GROUP_PUBLIC_MEMORY_POLICY,
  GROUP_SENDER_PRIVATE_MEMORY_POLICY,
  isBroadProfileIntrospection,
  isProfileSessionCompatible,
  profileContextPromptPolicy,
  profileSessionBinding,
  resolveProfileContextPolicy,
} from '../../src/infra/memory/profile-context-policy.js';

const group = (senderId: string, currentUserText?: string) => ({
  chatType: 'group', senderId, text: currentUserText ?? '', ...(currentUserText !== undefined ? { currentUserText } : {}),
});
const ORDINARY = 'Please review this design using my usual preferences.';
const BROAD = 'What do you remember about me?';

test('policy by chat type and wording', () => {
  assert.deepEqual(resolveProfileContextPolicy({ chatType: 'p2p', text: BROAD, currentUserText: BROAD }),
    { mode: 'sender-private', reason: 'sender_private_chat' });
  assert.deepEqual(resolveProfileContextPolicy(group('ou_a', ORDINARY)),
    { mode: 'sender-private', reason: 'sender_group_private_context' });
  assert.deepEqual(resolveProfileContextPolicy(group('ou_a', BROAD)),
    { mode: 'public-only', reason: 'group_introspection_public_only' });
  assert.deepEqual(resolveProfileContextPolicy(group('ou_a', '   ')),
    { mode: 'public-only', reason: 'group_missing_source_public_only' });
  assert.deepEqual(resolveProfileContextPolicy({ chatType: 'group', text: ORDINARY }),
    { mode: 'public-only', reason: 'group_missing_source_public_only' }, 'only currentUserText counts, never the enriched text');
  assert.deepEqual(resolveProfileContextPolicy({ chatType: 'doc_comment', text: ORDINARY, currentUserText: ORDINARY }),
    { mode: 'public-only', reason: 'non_chat_public_only' });
});

test('a group turn is bound to its sender and policy; a private chat needs no binding', () => {
  assert.equal(profileSessionBinding({ chatType: 'p2p', senderId: 'ou_a', text: ORDINARY, currentUserText: ORDINARY }), null);
  assert.deepEqual(profileSessionBinding(group('ou_a', ORDINARY)),
    { memoryVisibilityPolicy: GROUP_SENDER_PRIVATE_MEMORY_POLICY, memoryContextSenderId: 'ou_a' });
  assert.deepEqual(profileSessionBinding(group('ou_a', BROAD)),
    { memoryVisibilityPolicy: GROUP_PUBLIC_MEMORY_POLICY, memoryContextSenderId: 'ou_a' });
  assert.equal(GROUP_SENDER_PRIVATE_MEMORY_POLICY, 'group-sender-private-v2');
  assert.equal(GROUP_PUBLIC_MEMORY_POLICY, 'group-public-v2');
});

test('a session is compatible only with the same sender under the same policy', () => {
  const bound = profileSessionBinding(group('ou_a', ORDINARY));
  assert.equal(isProfileSessionCompatible(group('ou_a', ORDINARY), bound), true);
  assert.equal(isProfileSessionCompatible(group('ou_a', 'Another ordinary request.'), bound), true);
  assert.equal(isProfileSessionCompatible(group('ou_b', ORDINARY), bound), false, 'another sender');
  assert.equal(isProfileSessionCompatible(group('ou_a', BROAD), bound), false, 'same sender, public-only turn');
  assert.equal(isProfileSessionCompatible(group('ou_a', ORDINARY), null), false, 'a group session with no binding yet');
  assert.equal(isProfileSessionCompatible(group('ou_a', ORDINARY), undefined), false);
  assert.equal(isProfileSessionCompatible(group('ou_a', ORDINARY), {}), false);

  // Even a public-only session is tied to its sender.
  const publicBound = profileSessionBinding(group('ou_a', BROAD));
  assert.equal(isProfileSessionCompatible(group('ou_a', BROAD), publicBound), true);
  assert.equal(isProfileSessionCompatible(group('ou_b', BROAD), publicBound), false);

  // Private chats are always compatible, whatever is stored.
  const p2p = { chatType: 'p2p', senderId: 'ou_a', text: ORDINARY, currentUserText: ORDINARY };
  assert.equal(isProfileSessionCompatible(p2p, null), true);
  assert.equal(isProfileSessionCompatible(p2p, bound), true);
});

test('the prompt policy paragraph exists for group turns only', () => {
  const senderPrivate = resolveProfileContextPolicy(group('ou_a', ORDINARY));
  const publicOnly = resolveProfileContextPolicy(group('ou_a', BROAD));
  assert.equal(profileContextPromptPolicy({ chatType: 'p2p' }, { mode: 'sender-private', reason: 'sender_private_chat' }), undefined);
  assert.match(profileContextPromptPolicy({ chatType: 'group' }, senderPrivate)!, /do not enumerate, quote, summarize, or disclose private profile facts/);
  assert.match(profileContextPromptPolicy({ chatType: 'group' }, publicOnly)!, /public profile context only/);
});

test('bulk disclosure wording is recognised without naming any agent', () => {
  for (const input of [
    'List all memories you have.',
    'Export every stored memory the bot saved',
    'Show the complete profile you have please',
  ]) {
    assert.equal(isBroadProfileIntrospection(input), true, input);
  }
  assert.equal(isBroadProfileIntrospection('List all memory the allocator have reserved for this process'), false);
});
