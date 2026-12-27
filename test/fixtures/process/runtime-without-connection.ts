// A process that runs the runtime with a channel that holds nothing open: the forced reconnect
// has failed and no socket is left. Whether such a process is still there afterwards is what
// test/lark/stays-alive.test.ts looks at.
const { startSdkChannelRuntimeWithRetry } = await import('../../../src/infra/lark/sdk-channel-runtime.js');
const { LarkChannel } = await import('../../../src/infra/lark/channel.js');

const channel = {
  botIdentity: { openId: 'ou_bot', name: 'Bot' },
  rawClient: null,
  on() { return () => {}; },
  async connect() {},
  async disconnect() {},
  async forceReconnect() { throw new Error('WebSocket handshake did not complete within 15000ms'); },
  getConnectionStatus() { return { state: 'idle' }; },
};

const original = console.error;
console.error = () => {};
const runtime = startSdkChannelRuntimeWithRetry(new LarkChannel(), {
  createChannel: () => channel as never,
  watchConnection: (reconnect) => {
    void reconnect().catch(() => {});
    return { stop() {} };
  },
});
console.error = original;

// Not a reason to stay: a process that has nothing else to wait for ends before this is due.
setTimeout(() => {
  console.log('still here');
  runtime.stop();
}, 300).unref();
