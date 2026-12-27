import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJobDelivery } from '../../src/app/job-delivery.js';
import type { ReplyRequest, ReplySendResult } from '../../src/infra/lark/reply-sender.js';
import { seedJob } from './kit.js';

function setup(results: Array<Partial<ReplySendResult> | Error>, over: { online?: () => Promise<boolean>; elapse?: boolean } = {}) {
  const sent: ReplyRequest[] = [];
  const sleeps: number[] = [];
  let i = 0;
  let clock = 5_000_000;
  const delivery = createJobDelivery({
    ...(over.online ? { online: over.online } : {}),
    now: () => clock,
    sendReply: async (request) => {
      sent.push(request);
      const r = results[Math.min(i++, results.length - 1)];
      if (r instanceof Error) throw r;
      return { sentCount: 1, statusText: 'sent', ...r };
    },
    sleep: async (ms) => { sleeps.push(ms); if (over.elapse) clock += ms; },
  });
  return { delivery, sent, sleeps, advance: (ms: number) => { clock += ms; } };
}

test('a result is a card to the target chat, not a reply to anything; its footer names who ran it, the task it came from and what the conversation of the run holds', async () => {
  const { delivery, sent } = setup([{}]);
  const job = await seedJob({ meta: { name: 'Weekly report', target_chat_id: 'oc_team_chat', agent: 'b', model: 'model-x' } });
  const r = await delivery.deliver(job, { type: 'job_result', text: '3 issues are open.', ranBy: 'b:model-real', context: '📊 28.3k (6%)' });
  assert.equal(r.status, 'sent');
  assert.deepEqual(sent, [{ chat_id: 'oc_team_chat', text: '3 issues are open.', format: 'card', footer: `b:model-real · Weekly report · ${job.meta.id} · 📊 28.3k (6%)`, routing: 'standalone' }]);
});

test('a report that does not say who ran it is labelled from the task itself', async () => {
  const { delivery, sent } = setup([{}]);
  const named = await seedJob({ meta: { name: 'Weekly report', agent: 'b', model: 'model-x' } });
  const plain = await seedJob({ meta: { name: 'Daily', agent: 'a' } });
  await delivery.deliver(named, { type: 'error_report', text: 'Interrupted.' });
  await delivery.deliver(plain, { type: 'job_result', text: 'Done.' });
  await delivery.deliver(plain, { type: 'job_message', text: 'Stand-up in 5 minutes.', ranBy: 'never shown' });
  assert.deepEqual(sent.map((s) => s.footer), [`b:model-x · Weekly report · ${named.meta.id}`, `a · Daily · ${plain.meta.id}`, undefined]);
  assert.equal('footer' in sent[2], false, 'a fixed message is plain text: no agent ran and there is no footer');
});

test('an error report is a card with the footer too; a fixed message is plain text without one', async () => {
  const { delivery, sent } = setup([{}]);
  const job = await seedJob();
  await delivery.deliver(job, { type: 'error_report', text: 'It failed.' });
  await delivery.deliver(job, { type: 'job_message', text: 'Stand-up in 5 minutes.' });
  assert.deepEqual([sent[0].format, Boolean(sent[0].footer)], ['card', true]);
  assert.deepEqual(sent[1], { chat_id: job.meta.target_chat_id, text: 'Stand-up in 5 minutes.', format: 'text', routing: 'standalone' });
});

const apiError = (code: number, msg: string, status = 400): Error =>
  Object.assign(new Error(`Feishu API [${code}]: ${msg}`), { response: { status, data: { code, msg } } });
const httpError = (status: number): Error => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status } });

test('a temporary error is retried with growing delays and then succeeds', async () => {
  const { delivery, sent, sleeps } = setup([apiError(99991400, 'request trigger frequency limit'), httpError(429), {}]);
  const r = await delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' });
  assert.deepEqual([r.status, sent.length, sleeps], ['sent', 3, [30_000, 60_000]]);
});

test('retries stop after 5 attempts', async () => {
  const { delivery, sent, sleeps } = setup([httpError(429)]);
  const r = await delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' });
  assert.deepEqual([r.status, sent.length, sleeps], ['failed', 5, [30_000, 60_000, 120_000, 240_000]]);
  assert.match(r.error ?? '', /429/);
});

test('an outcome that is not known (timeout, 5xx, dropped connection) is not sent again', async () => {
  for (const failure of [new Error('send message timed out after 30000ms'), Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), httpError(504),
    { isError: true, errorText: 'Failed during rich split delivery after 1 message(s)' }]) {
    const { delivery, sent, sleeps } = setup([failure as Error]);
    const r = await delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' });
    assert.deepEqual([r.status, sent.length, sleeps.length], ['failed', 1, 0]);
    assert.ok(r.error);
  }
});

test('a report with a run id that failed on the network is sent again: its id keeps a repeat from arriving twice', async () => {
  for (const failure of [Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' }), new Error('send message timed out after 30000ms'),
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }), httpError(504),
    { isError: true, errorText: 'Failed during rich split delivery after 1 message(s): socket hang up' }]) {
    const { delivery, sent } = setup([failure as Error, {}]);
    const r = await delivery.deliver(await seedJob({ runtime: { run_id: 'run-9' } }), { type: 'job_result', text: 'x' });
    assert.deepEqual([r.status, sent.length], ['sent', 2], String((failure as Error).message ?? (failure as { errorText: string }).errorText));
    assert.equal(sent[0].idempotencyKey, sent[1].idempotencyKey);
  }
});

test('while Feishu cannot be reached the report waits; it goes out when it can be', async () => {
  const answers = [false, false, true];
  let looks = 0;
  const { delivery, sent } = setup([Object.assign(new Error('getaddrinfo ENOTFOUND open.feishu.cn'), { code: 'ENOTFOUND' }), {}], { online: async () => answers[Math.min(looks++, 2)]! });
  const r = await delivery.deliver(await seedJob({ runtime: { run_id: 'run-9' } }), { type: 'job_result', text: 'x' });
  assert.deepEqual([r.status, sent.length, looks], ['sent', 2, 3]);
});

test('a report whose outcome is not known is not repeated once a repeat could arrive twice, and the reason says so', async () => {
  const { delivery, sent } = setup([httpError(502)], { elapse: true });
  const r = await delivery.deliver(await seedJob({ runtime: { run_id: 'run-9' } }), { type: 'job_result', text: 'x' });
  assert.equal(r.status, 'failed');
  assert.ok(sent.length > 3, `tried ${sent.length} times inside the hour`);
  assert.match(r.error ?? '', /是否送达未知/);
});

test('a refusal is still final for a report with a run id', async () => {
  const { delivery, sent } = setup([apiError(230001, 'invalid request parameter'), {}]);
  const r = await delivery.deliver(await seedJob({ runtime: { run_id: 'run-9' } }), { type: 'job_result', text: 'x' });
  assert.deepEqual([r.status, sent.length], ['failed', 1]);
});

test('a chat that no longer admits the bot is reported as gone', async () => {
  for (const failure of [apiError(230002, 'Bot/User can NOT be out of the chat.'), apiError(99991672, 'No permission'), httpError(403), httpError(404)]) {
    const { delivery, sent } = setup([failure]);
    const r = await delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' });
    assert.deepEqual([r.status, sent.length], ['target-gone', 1], failure.message);
    assert.ok(r.error);
  }
});

test('any other error fails without a retry, and nothing sent counts as failed', async () => {
  const other = setup([apiError(230001, 'invalid request parameter')]);
  assert.deepEqual([(await other.delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' })).status, other.sent.length], ['failed', 1]);
  const nothing = setup([{ sentCount: 0, statusText: 'nothing sent' }]);
  assert.equal((await nothing.delivery.deliver(await seedJob(), { type: 'job_result', text: 'x' })).status, 'failed');
});

test('a report carries its run id as the idempotency key, so a repeated send of one run cannot arrive twice', async () => {
  const { delivery, sent } = setup([{}]);
  const job = await seedJob({ runtime: { run_id: 'run-123' } });
  await delivery.deliver(job, { type: 'job_result', text: 'x' });
  assert.equal(sent[0].idempotencyKey, `job:${job.meta.id}:run-123`);
});

test('a sent report says which messages it became', async () => {
  const { delivery } = setup([{ sentCount: 2, messageIds: ['om_a', 'om_b'] }]);
  const job = await seedJob();
  assert.deepEqual(await delivery.deliver(job, { type: 'job_result', text: 'long report' }), { status: 'sent', messageIds: ['om_a', 'om_b'] });
});

test('the pictures a result names are checked against the task\'s own work directory and go out inside the report; the copies are removed after sending, also when it fails', async () => {
  const sent: ReplyRequest[] = [];
  const asked: Array<{ text: string; cwd: string; ownDirs?: string[] }> = [];
  const logs: string[] = [];
  let cleaned = 0;
  let fail = false;
  const delivery = createJobDelivery({
    sendReply: async (request) => { sent.push(request); if (fail) throw new Error('boom'); return { sentCount: 1, statusText: 'sent' }; },
    inlineImages: async (text, from) => {
      asked.push({ text, ...from });
      return { images: [{ target: 'chart.png', path: '/outbox/send-1/chart.png' }, { target: '/other/x.png' }], problems: ['x.png: refused'], cleanup: async () => { cleaned++; } };
    },
    workDir: (job) => `/work/_jobs/${job.meta.id}`,
    log: (line) => logs.push(line),
    sleep: async () => {},
  });
  const job = await seedJob();
  const text = '| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![chart](chart.png)';
  assert.equal((await delivery.deliver(job, { type: 'job_result', text })).status, 'sent');
  assert.deepEqual(asked, [{ text, cwd: `/work/_jobs/${job.meta.id}` }]);
  assert.deepEqual(sent[0].inlineImages, [{ target: 'chart.png', path: '/outbox/send-1/chart.png' }, { target: '/other/x.png' }]);
  assert.equal(sent[0].format, 'card');
  assert.equal(cleaned, 1);
  assert.match(logs.join('\n'), /1 image\(s\) of the report of .* not sent: x\.png: refused/);

  // What the connector or the task's creator wrote is sent as it is.
  await delivery.deliver(job, { type: 'error_report', text: 'Failed: ![x](chart.png)' });
  await delivery.deliver(job, { type: 'job_message', text: 'Fixed ![x](chart.png)' });
  assert.equal(asked.length, 1);
  assert.deepEqual(sent.slice(1).map((s) => 'inlineImages' in s), [false, false]);

  fail = true;
  assert.equal((await delivery.deliver(job, { type: 'job_result', text })).status, 'failed');
  assert.equal(cleaned, 2);
});

test('a result without pictures, or a delivery that cannot show them, sends the report unchanged', async () => {
  const { delivery, sent } = setup([{}]);
  const job = await seedJob();
  await delivery.deliver(job, { type: 'job_result', text: '![chart](chart.png)' });
  assert.equal('inlineImages' in sent[0], false);

  const requests: ReplyRequest[] = [];
  const none = createJobDelivery({
    sendReply: async (request) => { requests.push(request); return { sentCount: 1, statusText: 'sent' }; },
    inlineImages: async () => ({ images: [], problems: [], cleanup: async () => {} }),
    workDir: () => '/work',
  });
  await none.deliver(job, { type: 'job_result', text: 'No pictures.' });
  assert.equal('inlineImages' in requests[0], false);
});
