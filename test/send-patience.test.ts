// What is done about a send that failed because the network was not there: which failures are of that
// kind, how long sending again stays safe, and what is waited for in between.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { withFeishuRetry } from '../src/infra/lark/feishu-retry.js';
import { createPatience, networkFailureKind } from '../src/app/send-patience.js';

const coded = (code: string, message = code): Error => Object.assign(new Error(message), { code });
const http = (status: number): Error => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: {} } });
const api = (code: number, msg: string, status = 400): Error => Object.assign(new Error(msg), { response: { status, data: { code, msg } } });

test('a request that never left is told from one whose outcome is not known, and both from a refusal', () => {
  for (const err of [coded('ENOTFOUND', 'getaddrinfo ENOTFOUND open.feishu.cn'), coded('EAI_AGAIN'), coded('ECONNREFUSED'), coded('ENETUNREACH'), coded('EHOSTUNREACH')]) {
    assert.equal(networkFailureKind(err), 'not-sent', err.message);
  }
  for (const err of [coded('ECONNRESET', 'socket hang up'), coded('ETIMEDOUT'), coded('ECONNABORTED', 'timeout of 60000ms exceeded'), new Error('send message timed out after 30000ms'), http(502), http(504)]) {
    assert.equal(networkFailureKind(err), 'unknown-outcome', err.message);
  }
  for (const err of [api(230001, 'invalid request parameter'), api(230002, 'Bot/User can NOT be out of the chat.'), http(403), http(429), new Error('card refused'), null, undefined]) {
    assert.equal(networkFailureKind(err), null, String((err as Error | null)?.message));
  }
});

test('the kind is found when the error was wrapped, and in the text of a failure that was only reported', () => {
  const wrapped = Object.assign(new Error('lark_transport.message.reply failed after 3 attempts: getaddrinfo ENOTFOUND open.feishu.cn'), { cause: coded('ENOTFOUND') });
  assert.equal(networkFailureKind(wrapped), 'not-sent');
  assert.equal(networkFailureKind('lark_transport.message.create failed after 3 attempts: getaddrinfo ENOTFOUND open.feishu.cn'), 'not-sent');
  assert.equal(networkFailureKind('Failed during rich split delivery after 1 message(s): socket hang up'), 'unknown-outcome');
  assert.equal(networkFailureKind('Partially sent 1 card message(s)'), null);
});

function clock() {
  let now = 1_000_000;
  const sleeps: number[] = [];
  return { now: () => now, sleeps, sleep: async (ms: number) => { sleeps.push(ms); now += ms; }, advance: (ms: number) => { now += ms; } };
}

test('after a failure it waits, longer each time, and says to try again', async () => {
  const c = clock();
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000, maxDelayMs: 60_000 });
  for (let i = 0; i < 6; i++) assert.equal(await patience.afterFailure('not-sent'), 'again');
  assert.deepEqual(c.sleeps, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
});

test('while Feishu cannot be reached nothing is sent: it looks again until it can', async () => {
  const c = clock();
  const answers = [false, false, false, true];
  let looks = 0;
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000, online: async () => answers[Math.min(looks++, answers.length - 1)]! });
  assert.equal(await patience.afterFailure('not-sent'), 'again');
  assert.equal(looks, 4);
  assert.deepEqual(c.sleeps, [5_000, 15_000, 15_000, 15_000]);
});

test('a send whose outcome is not known is not repeated once a repeat could arrive twice', async () => {
  const c = clock();
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000 });
  assert.equal(await patience.afterFailure('unknown-outcome'), 'again');
  c.advance(49 * 60_000);
  assert.equal(await patience.afterFailure('not-sent'), 'again', 'still inside the hour in which Feishu drops a repeat');
  c.advance(60_000);
  assert.equal(await patience.afterFailure('not-sent'), 'outcome-unknown');
});

test('a send that never left is tried for hours, across a night of sleep, and then given up', async () => {
  const c = clock();
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000 });
  assert.equal(await patience.afterFailure('not-sent'), 'again');
  c.advance(8 * 3600_000);
  assert.equal(await patience.afterFailure('not-sent'), 'again');
  c.advance(5 * 3600_000);
  assert.equal(await patience.afterFailure('not-sent'), 'too-long');
});

test('a probe that never says yes does not hold a send for ever', async () => {
  const c = clock();
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000, online: async () => false });
  assert.equal(await patience.afterFailure('not-sent'), 'again', 'after a while it is tried anyway: where Feishu is reached through a proxy the probe is no use');
  assert.ok(c.now() - 1_000_000 <= 11 * 60_000, `waited ${(c.now() - 1_000_000) / 60000} minutes`);
});

test('a probe that throws counts as not reachable, and nothing is thrown', async () => {
  const c = clock();
  let looks = 0;
  const patience = createPatience({ now: c.now, sleep: c.sleep, firstDelayMs: 5_000, online: async () => { if (++looks < 3) throw new Error('boom'); return true; } });
  assert.equal(await patience.afterFailure('not-sent'), 'again');
  assert.equal(looks, 3);
});

test('a send whose first try may have arrived counts as that, whatever the tries after it ran into', async () => {
  let n = 0;
  const original = console.error;
  console.error = () => {};
  const failure = await withFeishuRetry('send', async () => {
    throw ++n === 1 ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' });
  }, { attempts: 3, baseDelayMs: 1 }).then(() => null, (err: unknown) => err).finally(() => { console.error = original; });
  assert.equal(n, 3);
  assert.equal(networkFailureKind(failure), 'unknown-outcome');
  // Wrapped once more, as the reply sender does.
  assert.equal(networkFailureKind(Object.assign(new Error('reply failed'), { cause: failure })), 'unknown-outcome');
});

test('a connection that was never made is not-sent: a captive portal, a proxy that answers with its own certificate, no address to send from', () => {
  for (const code of ['ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'EPROTO', 'EADDRNOTAVAIL']) {
    assert.equal(networkFailureKind(Object.assign(new Error(`request failed: ${code}`), { code })), 'not-sent', code);
  }
  assert.equal(networkFailureKind(Object.assign(new Error('connect ETIMEDOUT 1.2.3.4:443'), { code: 'ETIMEDOUT', syscall: 'connect' })), 'not-sent');
  assert.equal(networkFailureKind(Object.assign(new Error('read ETIMEDOUT'), { code: 'ETIMEDOUT', syscall: 'read' })), 'unknown-outcome');
});
