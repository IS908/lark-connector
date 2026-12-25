// The reporter and the thinking bubble put together the way a turn uses them, with the time limits
// they really have: a first write is waited for 10 seconds, creating the bubble for 20. What these
// pin is that a turn has one progress message however long the bubble takes to appear.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ProgressReporter, type ProgressView } from '../src/app/progress-reporter.js';
import { ProgressCot } from '../src/infra/lark/progress-cot.js';
import type { AgentEvent } from '../src/ports/agent.js';

interface Call { method: string; url: string; params?: Record<string, unknown>; data?: any }
const flush = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };
const tool = (name: string): AgentEvent => ({ kind: 'tool', phase: 'start', name });

function rig(t: TestContext, createAnswersAfterMs: number) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const calls: Call[] = [];
  const lines: string[] = [];
  /** What the card that stands in for the bubble was asked to show. */
  const card: string[] = [];
  const client = {
    request: async (req: Call) => {
      calls.push(req);
      if (req.method === 'POST' && req.url.endsWith('/message_cot')) {
        await new Promise((resolve) => setTimeout(resolve, createAnswersAfterMs));
        return { code: 0, data: { cot_id: 'cot_1', message_id: 'om_cot_1' } };
      }
      return { code: 0 };
    },
  };
  const cot = new ProgressCot({ client: () => client, log: (line) => lines.push(line) });
  let surface: 'cot' | 'card' = 'card';
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxUpdates: 15, minIntervalMs: 15000,
    send: async (view: ProgressView) => {
      const bubble = await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view).catch(() => null);
      if (bubble) { surface = 'cot'; return bubble; }
      card.push(`open ${view.status.split(' ')[0]}`);
      surface = 'card';
      return { id: 'card_1', unlimited: true };
    },
    edit: async (id: string, view: ProgressView) => {
      if (surface === 'cot') await cot.update(id, view);
      else card.push(`update ${view.status.split(' ')[0]} steps=${view.steps.length}`);
    },
  });
  const advance = async (ms: number) => {
    for (let done = 0; done < ms; done += 250) { t.mock.timers.tick(Math.min(250, ms - done)); await flush(); }
  };
  const puts = () => calls.filter((c) => c.method === 'PUT');
  const eventTypes = (): string[] => puts().flatMap((c) => (c.data.events as Array<{ event_type: string }>).map((e) => e.event_type));
  const steps = (): string[] => puts().flatMap((c) => (c.data.events as Array<{ event_type: string; content: string }>)
    .filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => JSON.parse(e.content).toolCallName as string));
  const withdrawals = () => calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
  const closings = () => calls.filter((c) => c.url.includes('/complete/'));
  return { reporter, lines, card, advance, puts, eventTypes, steps, withdrawals, closings };
}

test('a bubble that appears after 12 seconds is the only progress of its turn: no card, and it is kept current and closed once', async (t) => {
  const r = rig(t, 12_000);
  r.reporter.start();
  r.reporter.onEvent(tool('shell'));
  await flush();
  await r.advance(11_000);
  r.reporter.onEvent(tool('read'));
  await r.advance(2_000);
  assert.deepEqual(r.card, [], 'no card');
  assert.ok(r.eventTypes().includes('RUN_STARTED'));
  await r.advance(5_000);
  assert.deepEqual(r.steps(), ['shell', 'read'], 'the step that came while the bubble was awaited is in it');
  r.reporter.onEvent(tool('grep'));
  await r.advance(4_000);
  assert.deepEqual(r.steps(), ['shell', 'read', 'grep']);
  const done = r.reporter.finish('done');
  await r.advance(3_000);
  await done;
  assert.equal(r.eventTypes().filter((type) => type === 'RUN_FINISHED').length, 1);
  assert.deepEqual(r.withdrawals(), []);
  assert.equal(r.closings().length, 0);
  assert.deepEqual(r.card, []);
  assert.match(r.lines.join('\n'), /took 12s to create/);
});

test('a bubble that appears after 25 seconds: a card took its place at 20, the bubble is withdrawn, the card is kept current and closed once', async (t) => {
  const r = rig(t, 25_000);
  r.reporter.start();
  r.reporter.onEvent(tool('shell'));
  await flush();
  await r.advance(19_000);
  assert.equal(r.card.length, 0, 'nothing else is put up while the bubble may still come');
  r.reporter.onEvent(tool('read'));
  await r.advance(2_000);
  assert.equal(r.card[0], 'open Working');
  await r.advance(5_000);
  assert.deepEqual(r.withdrawals(), ['/open-apis/im/v1/messages/om_cot_1']);
  assert.equal(r.puts().length, 0, 'the late bubble is never written to');
  assert.ok(r.card.includes('update Working steps=2'), `the card is kept current: ${JSON.stringify(r.card)}`);
  const done = r.reporter.finish('done');
  await r.advance(3_000);
  await done;
  assert.equal(r.card.filter((op) => op.startsWith('update Completed')).length, 1);
  assert.equal(r.card.at(-1)!.split(' ')[1], 'Completed', 'nothing after the close');
});
