// When an automatic archive of a conversation may run, and what got in the way of one that failed.
// Archiving waits for a conversation to go quiet, which on a laptop is about when its lid is closed:
// most summaries that failed had been started with no network, or lost the machine under them.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { createFlushGate } from '../../src/infra/memory/flush-gate.js';

test('online is what the probe says; a probe that fails says offline', async () => {
  assert.equal(await createFlushGate({ reachable: async () => true }).online(), true);
  assert.equal(await createFlushGate({ reachable: async () => false }).online(), false);
  assert.equal(await createFlushGate({ reachable: async () => { throw new Error('no route'); } }).online(), false);
});

test('a run nothing happened to was not disturbed', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const clock = { now: 0 };
    const gate = createFlushGate({ reachable: async () => true, now: () => clock.now });
    const watch = gate.watch();
    for (let i = 0; i < 12; i++) { clock.now += 5_000; mock.timers.tick(5_000); }
    assert.equal(await watch.disturbed(), null);
  } finally {
    mock.timers.reset();
  }
});

test('a run during which the machine slept was disturbed, and so says the reason', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const clock = { now: 0 };
    const gate = createFlushGate({ reachable: async () => true, now: () => clock.now });
    const watch = gate.watch();
    clock.now += 5_000; mock.timers.tick(5_000);
    // The lid was closed for a quarter of an hour: the next look comes that much late.
    clock.now += 15 * 60_000; mock.timers.tick(5_000);
    clock.now += 5_000; mock.timers.tick(5_000);
    assert.equal(await watch.disturbed(), 'the machine was asleep meanwhile');
  } finally {
    mock.timers.reset();
  }
});

test('a sleep that the run ends in is seen too, without a look after it', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const clock = { now: 0 };
    const gate = createFlushGate({ reachable: async () => true, now: () => clock.now });
    const watch = gate.watch();
    clock.now += 5_000; mock.timers.tick(5_000);
    clock.now += 20 * 60_000; // woken by the timeout of the run itself
    assert.equal(await watch.disturbed(), 'the machine was asleep meanwhile');
  } finally {
    mock.timers.reset();
  }
});

test('a run that ends with no network was disturbed', async () => {
  const gate = createFlushGate({ reachable: async () => false });
  const watch = gate.watch();
  assert.equal(await watch.disturbed(), 'the network was gone');
});

test('a watch that is stopped, or asked, leaves no timer behind', async () => {
  const before = mock.fn(globalThis.clearInterval);
  const original = globalThis.clearInterval;
  globalThis.clearInterval = before as unknown as typeof clearInterval;
  try {
    const gate = createFlushGate({ reachable: async () => true });
    gate.watch().stop();
    await gate.watch().disturbed();
    assert.equal(before.mock.callCount(), 2);
  } finally {
    globalThis.clearInterval = original;
  }
});
