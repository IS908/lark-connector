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

function setup(over: { maxUpdates?: number; firstDelayMs?: number; minIntervalMs?: number; sendId?: string | null; failEdit?: boolean | number; hangEdit?: boolean; sendGate?: Promise<void> } = {}) {
  const c = clock();
  const writes: Array<{ at: number; op: 'send' | 'edit'; id?: string; text: string }> = [];
  let refused = 0;
  const reporter = new ProgressReporter({
    firstDelayMs: over.firstDelayMs ?? 30000, maxUpdates: over.maxUpdates ?? 15, minIntervalMs: over.minIntervalMs ?? 15000,
    send: async (text) => {
      writes.push({ at: c.now(), op: 'send', text });
      await over.sendGate;
      return over.sendId === undefined ? 'om_1' : over.sendId;
    },
    edit: async (id, text) => {
      writes.push({ at: c.now(), op: 'edit', id, text });
      if (over.hangEdit) await new Promise(() => {});
      // true: every rewrite is refused; a number: only that many
      if (over.failEdit === true || (typeof over.failEdit === 'number' && ++refused <= over.failEdit)) throw new Error('edit refused');
    },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  /** Lets the queued writes run, then advances the clock. */
  const advance = async (ms: number) => { c.advance(ms); await settle(); };
  return { c, writes, reporter, advance };
}
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

test('nothing before firstDelayMs', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(29999);
  assert.equal(writes.length, 0);
});

test('the first write is a new message listing the steps so far', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  await advance(1000);
  reporter.onEvent(tool('search'));
  await advance(4000);
  reporter.onEvent(tool('shell'));
  await advance(25000);
  assert.deepEqual(writes, [{ at: 30000, op: 'send', text: '处理中 · 已执行 2 步\n· search\n· shell' }]);
});

test('a tool that starts after the delay is reported at once', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  await advance(40000);
  reporter.onEvent(tool('shell'));
  await settle();
  assert.deepEqual(writes.map((w) => [w.at, w.op]), [[40000, 'send']]);
});

test('later steps rewrite the same message instead of sending another', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  reporter.onEvent(tool('search'));
  await advance(15000);
  assert.deepEqual(writes.map((w) => [w.op, w.id]), [['send', undefined], ['edit', 'om_1']]);
  assert.equal(writes[1].text, '处理中 · 已执行 2 步\n· shell\n· search');
});

test('the same tool run several times in a row takes one line', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  for (const name of ['shell', 'shell', 'shell', 'read', 'shell']) reporter.onEvent(tool(name));
  await advance(30000);
  assert.equal(writes[0].text, '处理中 · 已执行 5 步\n· shell ×3\n· read\n· shell');
});

test('only the latest lines are shown; older steps are counted', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  for (let i = 1; i <= 9; i++) reporter.onEvent(tool(`t${i}`));
  await advance(30000);
  assert.equal(writes[0].text, '处理中 · 已执行 9 步\n（更早的 3 步已省略）\n· t4\n· t5\n· t6\n· t7\n· t8\n· t9');
});

test('writes are capped, and the gap between them grows', async () => {
  const { writes, reporter, advance } = setup({ maxUpdates: 4 });
  reporter.start();
  // Small steps: a write is recorded when it runs, which is right after the clock step that made it due.
  for (let i = 0; i < 2400; i++) {
    reporter.onEvent(tool(`tool-${i}`));
    await advance(50);
  }
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit', 'edit', 'edit']);
  // 15000, then 15000 x 1.3, then 15000 x 1.3 x 1.3
  assert.deepEqual(writes.map((w) => w.at), [30000, 45000, 64500, 89850]);
});

test('no write if no tool event was seen; text and tool-end events do not count', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent({ kind: 'text', text: 'thinking out loud' });
  reporter.onEvent(tool('shell', 'end'));
  await advance(120000);
  assert.equal(writes.length, 0);
});

test('nothing is rewritten while no new step has started', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(600000);
  assert.equal(writes.length, 1);
});

test('stop() silences it', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(10000);
  reporter.stop();
  await advance(100000);
  reporter.onEvent(tool('other'));
  await advance(100000);
  assert.equal(writes.length, 0);
});

test('finish() rewrites the message as one closing line', async () => {
  for (const [state, word] of [['done', '已完成'], ['stopped', '已停止'], ['failed', '未完成']] as const) {
    const { writes, reporter, advance } = setup();
    reporter.start();
    for (const name of ['shell', 'read', 'shell']) reporter.onEvent(tool(name));
    await advance(30000);
    await advance(102000);
    await reporter.finish(state);
    assert.deepEqual(writes.at(-1), { at: 132000, op: 'edit', id: 'om_1', text: `${word} · 共 3 步 · 用时 2 分 12 秒` });
    reporter.onEvent(tool('late'));
    await advance(600000);
    assert.equal(writes.length, 2, 'nothing after the closing line');
  }
});

test('finish() writes nothing when no progress message was shown', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(5000);
  await reporter.finish('done');
  assert.equal(writes.length, 0);
});

test('the closing line is written even when the cap was reached', async () => {
  const { writes, reporter, advance } = setup({ maxUpdates: 1 });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  reporter.onEvent(tool('read'));
  await advance(45000);
  await reporter.finish('done');
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit']);
  assert.equal(writes[1].text, '已完成 · 共 2 步 · 用时 1 分 15 秒');
});

test('a message that cannot be rewritten is left alone', async () => {
  const { writes, reporter, advance } = setup({ sendId: null });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  reporter.onEvent(tool('read'));
  await advance(600000);
  await reporter.finish('done');
  assert.deepEqual(writes.map((w) => w.op), ['send']);
});

test('after a refused rewrite the steps are no longer updated, but the closing line is still written', async () => {
  const { writes, reporter, advance } = setup({ failEdit: 1 });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  reporter.onEvent(tool('read'));
  await advance(15000);
  reporter.onEvent(tool('grep'));
  await advance(600000);
  await reporter.finish('done');
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit', 'edit']);
  assert.match(writes[2].text, /^已完成 · 共 3 步/, 'a message left at "处理中" above a finished answer would mislead');
});

test('a turn that ends while the message is still being sent gets its closing line once the send is through', async () => {
  let open!: () => void;
  const { writes, reporter, advance } = setup({ sendGate: new Promise<void>((r) => { open = r; }) });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  const closed = reporter.finish('done');
  await settle();
  assert.deepEqual(writes.map((w) => w.op), ['send']);
  open();
  await closed;
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit']);
});

test('finish() does not wait long for a write that hangs', async () => {
  const { c, writes, reporter, advance } = setup({ hangEdit: true });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  reporter.onEvent(tool('read'));
  await advance(15000);
  let closed = false;
  void reporter.finish('done').then(() => { closed = true; });
  await advance(1999);
  assert.equal(closed, false);
  await advance(1);
  assert.equal(closed, true, 'the answer must not be held back by the progress message');
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit']);
  assert.equal(typeof c.now(), 'number');
});

test('a write that hangs is given up after a while, so later ones still go out', async () => {
  let n = 0;
  const c = clock();
  const ops: string[] = [];
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxUpdates: 15, minIntervalMs: 1000,
    send: async () => { ops.push('send'); return 'om_1'; },
    edit: async (_id, text) => { ops.push(`edit ${text.split(' ')[0]}`); if (++n === 1) await new Promise(() => {}); },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await settle();
  c.advance(1000);
  reporter.onEvent(tool('read')); // this rewrite hangs
  await settle();
  c.advance(10000);
  await settle();
  const closed = reporter.finish('done');
  c.advance(2000);
  await closed;
  assert.deepEqual(ops, ['send', 'edit 处理中', 'edit 已完成']);
});

test('at the highest setting a turn never asks for more than 20 rewrites', async () => {
  const { writes, reporter, advance } = setup({ maxUpdates: 20, firstDelayMs: 0, minIntervalMs: 0 });
  reporter.start();
  for (let i = 0; i < 500; i++) {
    reporter.onEvent(tool(`tool-${i}`));
    await advance(1);
  }
  await reporter.finish('done');
  assert.equal(writes.filter((w) => w.op === 'send').length, 1);
  assert.equal(writes.filter((w) => w.op === 'edit').length, 20);
});

test('maxUpdates 0 disables progress; a failing send does not throw', async () => {
  const off = setup({ maxUpdates: 0 });
  off.reporter.start();
  off.reporter.onEvent(tool('shell'));
  await off.advance(100000);
  await off.reporter.finish('done');
  assert.equal(off.writes.length, 0);

  const c = clock();
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxUpdates: 3, minIntervalMs: 0, send: async () => { throw new Error('feishu down'); }, edit: async () => {},
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  reporter.start();
  assert.doesNotThrow(() => reporter.onEvent(tool('shell')));
  await settle();
  await reporter.finish('done');
});

test('durations read naturally', async () => {
  for (const [ms, text] of [[42000, '42 秒'], [60000, '1 分 0 秒'], [3725000, '1 小时 2 分']] as const) {
    const { writes, reporter, advance } = setup({ firstDelayMs: 0 });
    reporter.start();
    reporter.onEvent(tool('shell'));
    await advance(ms);
    await reporter.finish('done');
    assert.equal(writes.at(-1)!.text, `已完成 · 共 1 步 · 用时 ${text}`);
  }
});

test('with a label, the message says which agent and model is at work, while running and when it ends', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  reporter.setLabel('b');
  reporter.onEvent(tool('shell'));
  await advance(30000);
  // The agent reports the model it actually runs on a little later.
  reporter.setLabel('b:model-x');
  reporter.onEvent(tool('read'));
  await advance(15000);
  await reporter.finish('done');
  assert.deepEqual(writes.map((w) => w.text.split('\n')[0]), [
    '处理中 · b · 已执行 1 步',
    '处理中 · b:model-x · 已执行 2 步',
    '已完成 · b:model-x · 共 2 步 · 用时 45 秒',
  ]);
});
