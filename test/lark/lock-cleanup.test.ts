import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerLockCleanup } from '../../src/infra/lark/resource-governance.js';

test('a second signal while shutting down is absorbed: the shutdown runs once and is not cut short', async () => {
  let shutdowns = 0;
  const lock = { release: () => {} } as unknown as Parameters<typeof registerLockCleanup>[0];
  const before = process.listenerCount('SIGWINCH');
  // A shutdown that is still in progress when the second signal arrives.
  registerLockCleanup(lock, ['SIGWINCH'], () => { shutdowns++; return new Promise<void>(() => {}); });
  process.emit('SIGWINCH');
  process.emit('SIGWINCH');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(shutdowns, 1);
  // With no handler left, the system's default action for the signal would end the process on the spot.
  // (The handler is left in place after the test: it has done its one shutdown and ignores everything else.)
  assert.equal(process.listenerCount('SIGWINCH'), before + 1, 'the handler stays installed');
});
