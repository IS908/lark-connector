// A laptop that hosts the bot sleeps and changes networks. The long connection it had before looks
// open afterwards and carries nothing. The watch notices the sleep or the change and has the
// connection made anew as soon as Feishu can be reached.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';
import { ConnectionWatch, networkFingerprint } from '../../src/infra/lark/connection-watch.js';

const SECOND = 1000;
const HOUR = 3600 * SECOND;

function setup() {
  const state = { now: 1_800_000_000_000, addresses: 'en0/10.0.0.2', reachable: true, failures: 0, probes: 0, connected: false };
  const reconnects: number[] = [];
  const lines: string[] = [];
  let release: (() => void) | null = null;
  const hold = { on: false };
  const watch = new ConnectionWatch({
    reconnect: async () => {
      reconnects.push(state.now);
      if (hold.on) await new Promise<void>((resolve) => { release = resolve; });
      if (state.failures > 0) { state.failures--; throw new Error('WebSocket handshake did not complete within 15000ms'); }
    },
    reachable: async () => { state.probes++; return state.reachable; },
    addresses: () => state.addresses,
    connected: () => state.connected,
    now: () => state.now,
    log: (line) => lines.push(line),
  });
  /** Time passes and the timer fires, as it does while the machine is awake. */
  const ticks = async (count: number, stepMs = 5 * SECOND) => {
    for (let i = 0; i < count; i++) { state.now += stepMs; await watch.tick(); }
  };
  return { state, reconnects, lines, watch, ticks, hold, release: () => release?.() };
}

test('while nothing changes the connection is left alone and nothing is probed', async () => {
  const { state, reconnects, ticks } = setup();
  await ticks(200);
  assert.deepEqual(reconnects, []);
  assert.equal(state.probes, 0);
});

test('after the machine was asleep the connection is made anew, once', async () => {
  const { state, reconnects, lines, watch, ticks } = setup();
  await ticks(3);
  state.now += 8 * HOUR;
  await watch.tick();
  assert.equal(reconnects.length, 1);
  await ticks(20);
  assert.equal(reconnects.length, 1, 'not again while nothing else happens');
  assert.ok(lines.some((line) => /asleep/.test(line) && /8h/.test(line)), lines.join('\n'));
});

test('a short pause of the timer is not taken for sleep', async () => {
  const { state, reconnects, watch } = setup();
  state.now += 20 * SECOND;
  await watch.tick();
  assert.deepEqual(reconnects, []);
});

test('after sleep it waits for the network before it reconnects', async () => {
  const { state, reconnects, watch, ticks } = setup();
  state.reachable = false;
  state.now += 2 * HOUR;
  await watch.tick();
  await ticks(10);
  assert.deepEqual(reconnects, [], 'nothing to connect to yet');
  state.reachable = true;
  await ticks(1);
  assert.equal(reconnects.length, 1);
});

test('a change of network without sleep has the connection made anew', async () => {
  const { state, reconnects, lines, ticks } = setup();
  await ticks(3);
  state.addresses = 'en0/192.168.1.7';
  await ticks(1);
  assert.equal(reconnects.length, 1);
  assert.ok(lines.some((line) => /network changed/.test(line)), lines.join('\n'));
});

test('losing the network and getting another one reconnects once the new one works', async () => {
  const { state, reconnects, ticks } = setup();
  state.addresses = '';
  state.reachable = false;
  await ticks(6);
  assert.deepEqual(reconnects, []);
  state.addresses = 'en0/172.16.4.9';
  state.reachable = true;
  await ticks(1);
  assert.equal(reconnects.length, 1);
});

test('a reconnect that fails is tried again, with a pause in between, until one works', async () => {
  const { state, reconnects, lines, watch, ticks } = setup();
  state.failures = 2;
  state.now += 1 * HOUR;
  await watch.tick();
  assert.equal(reconnects.length, 1);
  await ticks(1);
  assert.equal(reconnects.length, 1, 'not hammered: the next try waits');
  await ticks(40);
  assert.equal(reconnects.length, 3, 'two failures, then the one that worked');
  assert.ok(reconnects[1]! - reconnects[0]! >= 15 * SECOND);
  await ticks(40);
  assert.equal(reconnects.length, 3);
  assert.ok(lines.some((line) => /failed/.test(line)), lines.join('\n'));
});

test('reconnects that keep failing are tried at growing intervals, up to a few minutes', async () => {
  const { state, reconnects, watch, ticks } = setup();
  state.failures = 1000;
  state.now += 1 * HOUR;
  await watch.tick();
  await ticks(12 * 60 * 2);
  const gaps = reconnects.slice(1).map((at, i) => at - reconnects[i]!);
  assert.ok(gaps.length >= 6, `tried ${reconnects.length} times in two hours`);
  assert.ok(gaps[1]! > gaps[0]! && gaps[2]! > gaps[1]!, `gaps grow: ${gaps.slice(0, 4).join(', ')}`);
  assert.ok(Math.max(...gaps) <= 5 * 60 * SECOND + 5 * SECOND, `never more than five minutes apart: ${Math.max(...gaps)}`);
  assert.ok(reconnects.length < 40, `not hammered: ${reconnects.length} tries in two hours`);
});

test('after a reconnect that worked the next trouble starts with a short interval again', async () => {
  const { state, reconnects, watch, ticks } = setup();
  state.failures = 4;
  state.now += 1 * HOUR;
  await watch.tick();
  await ticks(200);
  const before = reconnects.length;
  assert.equal(before, 5);
  state.failures = 1;
  state.addresses = 'en0/192.168.1.7';
  await ticks(10);
  assert.equal(reconnects.length, before + 2, 'failed once, tried again within the minute');
});

test('a reconnect that lost to another one is not repeated: the connection is there', async () => {
  const { state, reconnects, lines, watch, ticks } = setup();
  // The SDK made its own reconnect meanwhile; ours was closed by it and reports a failure.
  state.failures = 1;
  state.connected = true;
  state.now += 1 * HOUR;
  await watch.tick();
  await ticks(60);
  assert.equal(reconnects.length, 1, 'a connection that stands is not torn down again');
  assert.ok(!lines.some((line) => /failed/.test(line)), lines.join('\n'));
});

test('a clock that is set back does not keep the watch from reconnecting', async () => {
  const { state, reconnects, ticks } = setup();
  state.addresses = 'en0/192.168.1.7';
  await ticks(1);
  assert.equal(reconnects.length, 1);
  state.now -= 6 * HOUR;
  state.addresses = 'en0/172.16.4.9';
  await ticks(2);
  assert.equal(reconnects.length, 2);
});

test('stopped while it was looking whether Feishu can be reached, it does not reconnect any more', async () => {
  let now = 1_800_000_000_000;
  let reconnects = 0;
  let answer: ((reachable: boolean) => void) | null = null;
  const watch = new ConnectionWatch({
    reconnect: async () => { reconnects++; },
    reachable: () => new Promise<boolean>((resolve) => { answer = resolve; }),
    addresses: () => 'en0/10.0.0.2',
    now: () => now,
    log: () => {},
  });
  now += 1 * HOUR;
  const looking = watch.tick();
  await new Promise((resolve) => setImmediate(resolve));
  watch.stop();
  answer!(true);
  await looking;
  assert.equal(reconnects, 0);
});

test('a second change shortly after the first reconnect gets its own reconnect', async () => {
  const { state, reconnects, ticks } = setup();
  state.addresses = 'en0/192.168.1.7';
  await ticks(1);
  // The VPN comes up a moment after the Wi-Fi.
  state.addresses = 'en0/192.168.1.7,utun4/10.8.0.3';
  await ticks(10);
  assert.equal(reconnects.length, 2);
});

test('never two reconnects at the same time', async () => {
  const { state, reconnects, watch, hold, release } = setup();
  hold.on = true;
  state.now += 1 * HOUR;
  const first = watch.tick();
  await new Promise((resolve) => setImmediate(resolve));
  state.now += 60 * SECOND;
  await watch.tick();
  state.now += 60 * SECOND;
  await watch.tick();
  assert.equal(reconnects.length, 1);
  hold.on = false;
  release();
  await first;
});

test('a probe or a reconnect that throws something odd does not break the watch', async () => {
  const lines: string[] = [];
  let now = 1_800_000_000_000;
  let calls = 0;
  const watch = new ConnectionWatch({
    reconnect: async () => { calls++; },
    reachable: async () => { throw new Error('probe broke'); },
    addresses: () => { throw new Error('no interfaces'); },
    now: () => now,
    log: (line) => lines.push(line),
  });
  now += 2 * HOUR;
  await watch.tick();
  now += 5 * SECOND;
  await watch.tick();
  assert.equal(calls, 0, 'a network that cannot be probed counts as not reachable');
});

test('started, it ticks by itself; stopped, it does not', async () => {
  let now = 1_800_000_000_000;
  let reconnects = 0;
  let addresses = 'en0/10.0.0.2';
  const watch = new ConnectionWatch({
    reconnect: async () => { reconnects++; },
    reachable: async () => true,
    addresses: () => addresses,
    now: () => now,
    log: () => {},
    intervalMs: 5,
  });
  watch.start();
  addresses = 'en0/10.0.0.3';
  const deadline = Date.now() + 2000;
  while (reconnects === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(reconnects, 1);
  watch.stop();
  addresses = 'en0/10.0.0.4';
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(reconnects, 1);
});

test('the fingerprint of the network is its outward IPv4 addresses', () => {
  const fingerprint = networkFingerprint({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as never],
    en0: [
      { address: 'fe80::1', family: 'IPv6', internal: false } as never,
      { address: '2408:8000::1234', family: 'IPv6', internal: false } as never,
      { address: '10.0.0.2', family: 'IPv4', internal: false } as never,
    ],
    utun4: [{ address: '10.8.0.3', family: 'IPv4', internal: false } as never],
    awdl0: undefined,
  });
  assert.equal(fingerprint, 'en0/10.0.0.2,utun4/10.8.0.3');
  // An address the machine gives itself while it has no network is no network.
  assert.equal(networkFingerprint({ en0: [{ address: '169.254.12.7', family: 'IPv4', internal: false } as never] }), '');
  // A temporary IPv6 address that rotates is not a change of network.
  assert.equal(networkFingerprint({ en0: [{ address: '2408:8000::9999', family: 'IPv6', internal: false } as never, { address: '10.0.0.2', family: 'IPv4', internal: false } as never] }), 'en0/10.0.0.2');
});

test('the channel SDK still has the reconnect the watch asks for', () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };
  const channel = createLarkChannel({ appId: 'cli_test', appSecret: 'test', transport: 'websocket', logger: quiet } as never) as any;
  assert.equal(typeof channel.forceReconnect, 'function');
  assert.equal(typeof channel.getConnectionStatus, 'function');
});
