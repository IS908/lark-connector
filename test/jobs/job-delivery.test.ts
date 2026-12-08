import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createJobDelivery } from '../../src/app/job-delivery.js';
import type { ReplyRequest, ReplySendResult } from '../../src/infra/lark/reply-sender.js';
import { seedJob } from './kit.js';

function setup(results: Array<Partial<ReplySendResult> | Error>) {
  const sent: ReplyRequest[] = [];
  const sleeps: number[] = [];
  let i = 0;
  const delivery = createJobDelivery({
    sendReply: async (request) => {
      sent.push(request);
      const r = results[Math.min(i++, results.length - 1)];
      if (r instanceof Error) throw r;
      return { sentCount: 1, statusText: 'sent', ...r };
    },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  return { delivery, sent, sleeps };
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
