import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProgressReporter } from '../src/app/progress-reporter.js';
import type { AgentEvent } from '../src/ports/agent.js';

/** Manual clock: timers fire only when advance() passes their due time. */
function clock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => { timers.set(++seq, { at: now + ms, fn }); return seq; },
    clearTimer: (id: unknown) => { timers.delete(id as number); },
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
  };
}
const tool = (name: string, phase: 'start' | 'end' = 'start'): AgentEvent => ({ kind: 'tool', phase, name });

function setup(over: { maxMessages?: number } = {}) {
  const c = clock();
  const sent: Array<{ at: number; text: string }> = [];
  const reporter = new ProgressReporter({
    firstDelayMs: 30000, maxMessages: over.maxMessages ?? 3, minIntervalMs: 15000,
    send: async (text) => { sent.push({ at: c.now(), text }); },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  return { c, sent, reporter };
}

test('nothing before firstDelayMs', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  c.advance(29999);
  assert.equal(sent.length, 0);
});

test('first message after 30000ms names the latest tool', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  c.advance(1000);
  reporter.onEvent(tool('search'));
  c.advance(4000);
  reporter.onEvent(tool('shell'));
  c.advance(25000);
  assert.deepEqual(sent, [{ at: 30000, text: '正在执行：shell' }]);
});

test('a tool that starts after the delay is reported at once', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  c.advance(40000);
  reporter.onEvent(tool('shell'));
  assert.deepEqual(sent, [{ at: 40000, text: '正在执行：shell' }]);
});

test('at most 3 messages, at least 15000ms apart', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  for (let i = 0; i < 40; i++) {
    reporter.onEvent(tool(`tool-${i}`));
    c.advance(5000);
  }
  assert.equal(sent.length, 3);
  assert.deepEqual(sent.map((s) => s.at), [30000, 45000, 60000]);
  assert.ok(sent.every((s, i) => i === 0 || s.at - sent[i - 1].at >= 15000));
});

test('no message if no tool event was seen; text and tool-end events do not count', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  reporter.onEvent({ kind: 'text', text: 'thinking out loud' });
  reporter.onEvent(tool('shell', 'end'));
  c.advance(120000);
  assert.equal(sent.length, 0);
});

test('the same tool is not announced twice without a new start', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  c.advance(120000);
  assert.equal(sent.length, 1);
});

test('stop() silences it', () => {
  const { c, sent, reporter } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  c.advance(10000);
  reporter.stop();
  c.advance(100000);
  reporter.onEvent(tool('other'));
  c.advance(100000);
  assert.equal(sent.length, 0);
});

test('maxMessages 0 disables progress; a failing send does not throw', async () => {
  const off = setup({ maxMessages: 0 });
  off.reporter.start();
  off.reporter.onEvent(tool('shell'));
  off.c.advance(100000);
  assert.equal(off.sent.length, 0);

  const c = clock();
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxMessages: 3, minIntervalMs: 0, send: async () => { throw new Error('feishu down'); },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  reporter.start();
  assert.doesNotThrow(() => reporter.onEvent(tool('shell')));
  await new Promise((r) => setImmediate(r));
});
