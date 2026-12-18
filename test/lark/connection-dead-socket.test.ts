// Against the real channel SDK and a stand-in for Feishu on this machine: a long connection that
// stays open and stops answering, which is what sleep or a change of network leaves behind. With the
// options the connector asks for, the SDK drops such a connection and makes a new one; and the
// reconnect the watch asks for replaces a connection on demand.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { test } from 'node:test';
import { createLarkChannel } from '@larksuite/channel';

process.env.LARK_APP_ID = 'cli_0123456789abcdef';
process.env.LARK_APP_SECRET = 'dead_socket_secret';

const { buildSdkChannelOptions } = await import('../../src/infra/lark/sdk-channel-scaffold.js');

/** Answers what the SDK asks while connecting, takes long connections, and never says a word on them. */
async function silentFeishu() {
  const sockets = new Set<Socket>();
  let connections = 0;
  const server = http.createServer((req, res) => {
    const send = (body: unknown) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    req.resume();
    req.on('end', () => {
      const port = (server.address() as AddressInfo).port;
      if (req.url?.startsWith('/open-apis/auth/v3/tenant_access_token')) return send({ code: 0, msg: 'ok', tenant_access_token: 't-stand-in', expire: 7200 });
      if (req.url?.startsWith('/open-apis/bot/v3/info')) return send({ code: 0, msg: 'ok', bot: { open_id: 'ou_bot', app_name: 'stand-in' } });
      if (req.url?.startsWith('/callback/ws/endpoint')) {
        // The server sets the pace. A ping goes out on connecting and then every 30 seconds: each ping
        // starts the wait for an answer afresh, so the wait has to be shorter than the pause between pings.
        return send({ code: 0, msg: 'ok', data: { URL: `ws://127.0.0.1:${port}/ws?device_id=1&service_id=1`, ClientConfig: { PingInterval: 30, ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0 } } });
      }
      res.writeHead(404);
      res.end();
    });
  });
  // The WebSocket handshake by hand; after it the connection is open and whatever arrives is ignored.
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', () => {});
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket as Socket));
    sockets.add(socket as Socket);
    connections++;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    domain: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    connections: () => connections,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  return check();
}

const quiet = { info() {}, warn() {}, error() {}, debug() {}, trace() {} };

test('a connection that stays open and stops answering is dropped and made anew', { timeout: 60_000 }, async () => {
  const feishu = await silentFeishu();
  // Without the keepalive: this is about the unanswered ping alone.
  const channel = createLarkChannel({ ...buildSdkChannelOptions(), domain: feishu.domain, logger: quiet, keepalive: { enabled: false } }) as any;
  try {
    await channel.connect();
    assert.equal(feishu.connections(), 1);
    // The first ping is never answered; ten seconds later the connection is given up.
    assert.ok(await until(() => feishu.connections() >= 2, 30_000), `still ${feishu.connections()} connection(s): the dead one was kept`);
  } finally {
    await channel.disconnect().catch(() => {});
    await feishu.close();
  }
});

test('the reconnect the watch asks for replaces the connection at once', { timeout: 30_000 }, async () => {
  const feishu = await silentFeishu();
  const channel = createLarkChannel({ ...buildSdkChannelOptions(), domain: feishu.domain, logger: quiet, keepalive: { enabled: false } }) as any;
  try {
    await channel.connect();
    assert.equal(feishu.connections(), 1);
    await channel.forceReconnect();
    assert.equal(feishu.connections(), 2);
    assert.equal(channel.getConnectionStatus()?.state, 'connected');
  } finally {
    await channel.disconnect().catch(() => {});
    await feishu.close();
  }
});
