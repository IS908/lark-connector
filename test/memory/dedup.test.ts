// Ported from codex-lark-plugin v2.22.0: scripts/memory-context-dedup-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
// Cases 4 and 5 of the reference drive LarkChannel.setMemoryStore / invalidateMemoryDedupScope, which were not ported;
// the tests after the smoke case cover invalidate() on the deduper itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MemoryContextDeduper,
  createMemoryDedupScopeKey,
} from '../../src/infra/memory/memory-context-dedup.js';

test('memory-context-dedup smoke', async () => {
function makeBlocks(profileContent = '- likes concise reviews') {
  return [
    {
      key: 'profile:ou_owner',
      kind: 'profile' as const,
      label: '[User Profile]',
      content: profileContent,
    },
    {
      key: 'thread_episode:ep_1',
      kind: 'thread_episode' as const,
      label: '[Thread Context score:0.90 2026-06-08]',
      content: 'prior thread decision',
    },
    {
      key: 'skill:review',
      kind: 'skill' as const,
      label: '[Skill: Review score:0.95]',
      content: 'Use concise review style.\n-> /tmp/review.md',
    },
  ];
}

// 1. Same chat/thread suppresses unchanged memory blocks inside the window.
{
  const deduper = new MemoryContextDeduper({ windowMs: 30 * 60 * 1000 });
  const scope = createMemoryDedupScopeKey('oc_chat', 'thread_1');

  const first = deduper.filter(scope, makeBlocks(), 1_000);
  assert.equal(first.injectedCount, 3);
  assert.equal(first.suppressedCount, 0);
  assert.match(first.memoryContext, /likes concise reviews/);
  assert.match(first.memoryContext, /prior thread decision/);
  assert.match(first.memoryContext, /Use concise review style/);

  const second = deduper.filter(scope, makeBlocks(), 2_000);
  assert.equal(second.injectedCount, 0);
  assert.equal(second.suppressedCount, 3);
  assert(second.bytesSaved > 0);
  assert.match(second.memoryContext, /<memory_context_omitted /);
  assert.match(second.memoryContext, /kind="profile"/);
  assert.doesNotMatch(second.memoryContext, /likes concise reviews/);
  assert.doesNotMatch(second.memoryContext, /prior thread decision/);
  assert.doesNotMatch(second.memoryContext, /Use concise review style/);
}

// 2. Content changes, new scopes, and window expiry re-inject context.
{
  const deduper = new MemoryContextDeduper({ windowMs: 100 });
  const scope = createMemoryDedupScopeKey('oc_chat', 'thread_1');
  deduper.filter(scope, makeBlocks(), 1_000);

  const changed = deduper.filter(scope, makeBlocks('- prefers release notes'), 1_010);
  assert.equal(changed.injectedCount, 1);
  assert.match(changed.memoryContext, /prefers release notes/);

  const otherScope = deduper.filter(createMemoryDedupScopeKey('oc_chat', 'thread_2'), makeBlocks(), 1_020);
  assert.equal(otherScope.injectedCount, 3);
  assert.match(otherScope.memoryContext, /likes concise reviews/);

  const expired = deduper.filter(scope, makeBlocks('- prefers release notes'), 1_200);
  assert.equal(expired.injectedCount, 3);
  assert.match(expired.memoryContext, /prefers release notes/);
  assert.match(expired.memoryContext, /prior thread decision/);
}

// 3. A zero window disables deduplication.
{
  const deduper = new MemoryContextDeduper({ windowMs: 0 });
  const scope = createMemoryDedupScopeKey('oc_chat', 'thread_1');
  deduper.filter(scope, makeBlocks(), 1_000);
  const second = deduper.filter(scope, makeBlocks(), 1_100);
  assert.equal(second.injectedCount, 3);
  assert.equal(second.suppressedCount, 0);
  assert.match(second.memoryContext, /likes concise reviews/);
}
});

// ── Added for lark-connector ──

function profileBlock(content = '- likes concise reviews') {
  return [{ key: 'profile:ou_owner', kind: 'profile' as const, label: '[User Profile]', content }];
}

test('invalidate() makes the next filter inject full blocks instead of "omitted" stubs', () => {
  const deduper = new MemoryContextDeduper({ windowMs: 30 * 60 * 1000 });
  const scope = createMemoryDedupScopeKey('oc_chat', 'thread_1');
  const otherScope = createMemoryDedupScopeKey('oc_chat', 'thread_2');
  deduper.filter(scope, profileBlock(), 1_000);
  deduper.filter(otherScope, profileBlock(), 1_000);
  assert.match(deduper.filter(scope, profileBlock(), 2_000).memoryContext, /<memory_context_omitted /);

  deduper.invalidate(scope);
  const after = deduper.filter(scope, profileBlock(), 3_000);
  assert.equal(after.injectedCount, 1);
  assert.equal(after.suppressedCount, 0);
  assert.match(after.memoryContext, /likes concise reviews/);
  assert.doesNotMatch(after.memoryContext, /<memory_context_omitted /);

  // Only the invalidated scope is reset.
  assert.match(deduper.filter(otherScope, profileBlock(), 3_000).memoryContext, /<memory_context_omitted /);
  // Invalidating a scope that was never seen is harmless.
  deduper.invalidate(createMemoryDedupScopeKey('oc_never', undefined));
});

test('the scope key separates a chat from its threads', () => {
  assert.equal(createMemoryDedupScopeKey('oc_chat'), 'oc_chat::_');
  assert.equal(createMemoryDedupScopeKey('oc_chat', undefined), createMemoryDedupScopeKey('oc_chat', ''));
  assert.notEqual(createMemoryDedupScopeKey('oc_chat'), createMemoryDedupScopeKey('oc_chat', 'thread_1'));
  const deduper = new MemoryContextDeduper({ windowMs: 30 * 60 * 1000 });
  deduper.filter(createMemoryDedupScopeKey('oc_chat'), profileBlock(), 1_000);
  assert.equal(deduper.filter(createMemoryDedupScopeKey('oc_chat', 'thread_1'), profileBlock(), 1_500).injectedCount, 1);
});

test('the oldest scope is forgotten once maxScopes is exceeded', () => {
  const deduper = new MemoryContextDeduper({ windowMs: 30 * 60 * 1000, maxScopes: 2 });
  deduper.filter('a', profileBlock(), 1_000);
  deduper.filter('b', profileBlock(), 1_000);
  deduper.filter('c', profileBlock(), 1_000);
  assert.equal(deduper.filter('a', profileBlock(), 1_100).injectedCount, 1, 'scope a was evicted, so it is injected again');
  assert.equal(deduper.filter('c', profileBlock(), 1_100).suppressedCount, 1);
});
