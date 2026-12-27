// What keeps the long connection from staying dead: the options the channel is created with, and
// the watch the runtime starts once it is connected.
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.LARK_APP_ID = 'cli_recovery_app_id';
process.env.LARK_APP_SECRET = 'recovery_secret';
process.env.LARK_ACK_EMOJI = '';

const { buildSdkChannelOptions } = await import('../../src/infra/lark/sdk-channel-scaffold.js');
const { startSdkChannelRuntimeWithRetry } = await import('../../src/infra/lark/sdk-channel-runtime.js');
const { LarkChannel } = await import('../../src/infra/lark/channel.js');

async function quietly<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try { return { result: await run(), lines }; } finally { console.error = original; }
}

function fakeSdkChannel(over: Record<string, unknown> = {}) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const calls: string[] = [];
  const status = { state: 'connected' };
  return {
    handlers,
    calls,
    status,
    channel: {
      botIdentity: { openId: 'ou_bot', name: 'Bot' },
      rawClient: null,
      on(name: string, handler: (...args: unknown[]) => unknown) { handlers.set(name, handler); return () => {}; },
      async connect() { calls.push('connect'); },
      async disconnect() { calls.push('disconnect'); },
      async forceReconnect() { calls.push('forceReconnect'); },
      getConnectionStatus() { return { state: status.state }; },
      ...over,
    },
  };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(check(), 'timed out waiting');
}

test('a connection that stopped answering is noticed: pings are answered within seconds or the connection is dropped', () => {
  const options = buildSdkChannelOptions();
  const pingTimeout = options.wsConfig?.pingTimeout;
  assert.ok(typeof pingTimeout === 'number' && pingTimeout > 0 && pingTimeout <= 30, `pingTimeout=${pingTimeout}`);
});

test('a handshake that hangs is given up, so that the next attempt can be made', () => {
  const options = buildSdkChannelOptions();
  assert.ok(typeof options.handshakeTimeoutMs === 'number' && options.handshakeTimeoutMs > 0 && options.handshakeTimeoutMs <= 60_000);
});

test('a request to Feishu that gets no answer is given up: nothing the SDK sends waits for ever', () => {
  const options = buildSdkChannelOptions();
  assert.ok(typeof options.httpTimeoutMs === 'number' && options.httpTimeoutMs >= 10_000 && options.httpTimeoutMs <= 120_000, `httpTimeoutMs=${options.httpTimeoutMs}`);
});

test('the SDK keeps checking that the connection is there and makes a new one when it is not', async () => {
  const options = buildSdkChannelOptions();
  assert.equal(options.keepalive?.enabled, true);
  assert.equal(typeof options.keepalive?.onUnrecoverable, 'function');
  const { lines } = await quietly(async () => options.keepalive!.onUnrecoverable!(new Error('WebSocket handshake did not complete within 15000ms')));
  assert.ok(lines.some((line) => /reconnect/i.test(line)), 'a reconnect that failed is in the log');
});

test('lines about the connection carry the time', async () => {
  const options = buildSdkChannelOptions();
  const { lines } = await quietly(async () => { (options.logger as any).info('[ws]', 'reconnect'); });
  assert.match(lines[0]!, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
});

test('once connected the runtime starts the watch, and the watch reconnects through the channel', async () => {
  const { channel, calls, status } = fakeSdkChannel();
  const watches: Array<{ reconnect: () => Promise<void>; connected: () => boolean; stopped: boolean }> = [];
  let connected = false;
  const { result: runtime } = await quietly(async () => startSdkChannelRuntimeWithRetry(new LarkChannel(), {
    createChannel: () => channel as never,
    onConnected: () => { connected = true; },
    watchConnection: (reconnect, connected) => {
      const watch = { reconnect, connected, stopped: false };
      watches.push(watch);
      return { stop: () => { watch.stopped = true; } };
    },
  }));
  await until(() => connected && watches.length === 1);

  await watches[0]!.reconnect();
  assert.deepEqual(calls, ['connect', 'forceReconnect']);
  // The watch can ask whether the connection stands, whoever made it.
  assert.equal(watches[0]!.connected(), true);
  status.state = 'reconnecting';
  assert.equal(watches[0]!.connected(), false);

  runtime.stop();
  assert.equal(watches[0]!.stopped, true, 'stopping the runtime stops the watch');
});

test('a channel that cannot reconnect on demand gets no watch', async () => {
  const { channel } = fakeSdkChannel({ forceReconnect: undefined });
  let watches = 0;
  let connected = false;
  const { result: runtime, lines } = await quietly(async () => {
    const started = startSdkChannelRuntimeWithRetry(new LarkChannel(), {
      createChannel: () => channel as never,
      onConnected: () => { connected = true; },
      watchConnection: () => { watches++; return { stop() {} }; },
    });
    await until(() => connected);
    return started;
  });
  runtime.stop();
  assert.equal(watches, 0);
  assert.ok(lines.some((line) => /cannot be reconnected on demand/.test(line)), lines.join('\n'));
});

test('losing and regaining the connection is written down with the time', async () => {
  const { channel, handlers } = fakeSdkChannel();
  let connected = false;
  const { result: runtime } = await quietly(async () => startSdkChannelRuntimeWithRetry(new LarkChannel(), {
    createChannel: () => channel as never,
    onConnected: () => { connected = true; },
    watchConnection: () => ({ stop() {} }),
  }));
  await until(() => connected);
  const { lines } = await quietly(async () => { handlers.get('reconnecting')!(); handlers.get('reconnected')!(); });
  runtime.stop();
  assert.equal(lines.length, 2);
  assert.match(lines[0]!, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.*connection lost/);
  assert.match(lines[1]!, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}.*connected again/);
});
