// What the channel SDK logs goes to the connector's log. Two things made that log hard to read: a
// notice of eleven lines printed at every reconnect, and failed requests printed as nested objects
// in which the platform's answer read "[object Object]".
import assert from 'node:assert/strict';
import { test } from 'node:test';

process.env.LARK_APP_ID = 'cli_sdk_log_app_id';
process.env.LARK_APP_SECRET = 'sdk_log_secret';

const { buildSdkChannelOptions } = await import('../../src/infra/lark/sdk-channel-scaffold.js');
const { redactErrorForLog } = await import('../../src/infra/lark/safe-log.js');

function capture(run: () => void): string[] {
  const original = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')); };
  try { run(); } finally { console.error = original; }
  return lines;
}

const NOTICE = 'receive events or callbacks through persistent connection only available in self-build & Feishu app, Configured in:\n        Developer Console(开发者后台)\n          ->\n        Events and Callbacks(事件与回调)';

test('the notice about how events are subscribed is printed once, not at every reconnect', () => {
  const logger = buildSdkChannelOptions().logger as any;
  // The SDK hands every line over as one list, the way its own logger wrapper does.
  const lines = capture(() => {
    logger.info(['[ws]', NOTICE]);
    logger.info(['[ws]', 'ws client ready']);
    logger.info(['[ws]', NOTICE]);
    logger.info(['[ws]', 'reconnect']);
    logger.info(['[ws]', NOTICE]);
  });
  assert.equal(lines.filter((line) => line.includes('persistent connection')).length, 1);
  assert.equal(lines.length, 3);
});

test('a request that Feishu refused is one line that says what was refused and why', () => {
  const logger = buildSdkChannelOptions().logger as any;
  const failure = Object.assign(new Error('Request failed with status code 400'), {
    response: {
      status: 400, statusText: 'Bad Request',
      data: { code: 231003, msg: 'The message is recalled.', error: { log_id: '2026122512000001' } },
      config: { method: 'post', url: 'https://open.feishu.cn/open-apis/im/v1/messages/om_x/reactions?receive_id_type=chat_id', headers: { Authorization: 'Bearer t-secret-token' } },
    },
  });
  // The SDK hands over the failure and the platform's answer as one list.
  const lines = capture(() => logger.error([failure, { code: 231003, msg: 'The message is recalled.', error: { log_id: '2026122512000001' } }]));

  assert.equal(lines.length, 1);
  const line = lines[0]!;
  assert.match(line, /^\[lark-channel-sdk\]\[error\] \d{4}-\d{2}-\d{2}T[\d:.]+Z request failed: HTTP 400 · code 231003 · The message is recalled\. · POST \/open-apis\/im\/v1\/messages\/om_x\/reactions · log_id 2026122512000001$/);
  assert.doesNotMatch(line, /object Object|undefined|Bearer|t-secret-token|receive_id_type/);
});

test('a failure that is not a refused request is logged as before, with nothing of a credential', () => {
  const logger = buildSdkChannelOptions().logger as any;
  const lines = capture(() => logger.error('[ws]', 'timeout of 15000ms exceeded'));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /timeout of 15000ms exceeded/);
});

test('the answer of the platform keeps its own words when it is logged', () => {
  assert.deepEqual(redactErrorForLog({ code: 230011, msg: 'The message was withdrawn.' }), { message: 'The message was withdrawn.', code: 230011 });
});

test('the notice is recognised as the SDK really logs it, through its own logger wrapper', async () => {
  const { LoggerProxy, LoggerLevel } = await import('@larksuiteoapi/node-sdk') as any;
  const proxy = new LoggerProxy(LoggerLevel.info, buildSdkChannelOptions().logger);
  const lines = capture(() => {
    for (let i = 0; i < 3; i++) proxy.info('[ws]', `${NOTICE} again`);
  });
  assert.ok(lines.length <= 1, `${lines.length} notices printed`);
});

test('what the SDK says a refused request was for stays in front of the line', () => {
  const logger = buildSdkChannelOptions().logger as any;
  const failure = Object.assign(new Error('Request failed with status code 502'), { response: { status: 502, config: { method: 'get', url: 'https://open.feishu.cn/open-apis/x/y?token=abc' } } });
  const lines = capture(() => logger.error(['[ws]', 'pull connect config failed', failure]));
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /\[ws\] pull connect config failed · request failed: HTTP 502 · GET \/open-apis\/x\/y$/);
});

// The SDK logs more than failures: a warning can carry the request it was about, a debug line the address
// of the long connection. A credential in any of them would sit in a log file that agents can be asked to read.
test('no credential reaches the log through any level of the SDK logger, whatever shape it comes in', () => {
  const logger = buildSdkChannelOptions().logger as any;
  const token = 't-g1041bcdEFGHijklMNOPqrstUVWXyz0123456789';
  const lines = capture(() => {
    logger.warn(['[http]', `retrying request with Authorization: Bearer ${token}`]);
    logger.warn(['[http]', { message: 'slow request', config: { url: 'https://open.feishu.cn/open-apis/im/v1/messages', headers: { Authorization: `Bearer ${token}` } } }]);
    logger.info(['[ws]', 'connecting to wss://msg-frontier.feishu.cn/ws/v2?device_id=77&access_key=AK-very-secret-1234567890&ticket=TK-very-secret-0987654321&service_id=3']);
    logger.debug(['[ws]', { url: 'wss://msg-frontier.feishu.cn/ws/v2', params: { access_key: 'AK-very-secret-1234567890', ticket: 'TK-very-secret-0987654321' } }]);
    logger.trace(['[auth]', { app_id: 'cli_sdk_log_app_id', app_secret: 'sdk_log_secret', tenant_access_token: token }]);
    logger.error(['[http]', `token ${token} was refused`]);
  });
  const all = lines.join('\n');
  assert.equal(lines.length, 6);
  for (const secret of [token, 'AK-very-secret-1234567890', 'TK-very-secret-0987654321', 'sdk_log_secret']) assert.ok(!all.includes(secret), `${secret.slice(0, 6)}… is in the log:\n${all}`);
  // What tells one line from another stays readable.
  assert.match(all, /slow request/);
  assert.match(all, /device_id=77/);
  assert.match(all, /service_id=3/);
  assert.match(all, /cli_sdk_log_app_id/);
});

test('an ordinary line of the SDK is logged as it was', () => {
  const logger = buildSdkChannelOptions().logger as any;
  const lines = capture(() => { logger.info(['[ws]', 'ws client ready']); logger.warn(['[ws]', 'reconnect in 3 s, attempt 2 of t-minus-zero']); });
  assert.match(lines[0], /\["\[ws\]","ws client ready"\]$/);
  assert.match(lines[1], /t-minus-zero/);
});
