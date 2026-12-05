import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeProfileLines } from '../../src/infra/memory/profile-policy.js';

test('a near-duplicate profile line is reported without printing either line', () => {
  const printed: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { printed.push(args.map(String).join(' ')); };
  try {
    mergeProfileLines('- lives in Hangzhou near the lake\n', '- lives in Hangzhou', { userId: 'ou_private_person', tier: 'private' });
  } finally {
    console.error = original;
  }
  assert.equal(printed.length, 1, 'the near-duplicate is still noticed');
  assert.doesNotMatch(printed[0], /Hangzhou/);
  assert.doesNotMatch(printed[0], /ou_private_person/);
  assert.match(printed[0], /near-duplicate/);
});
