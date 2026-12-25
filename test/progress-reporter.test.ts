import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ProgressReporter, renderProgressText, type ProgressView } from '../src/app/progress-reporter.js';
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
const tool = (name: string, phase: 'start' | 'end' = 'start', detail?: string): AgentEvent => ({ kind: 'tool', phase, name, ...(detail ? { detail } : {}) });

/**
 * A reporter over a recording surface. By default the surface is one that takes only a few rewrites
 * (a text message), and what is recorded is the view as that surface shows it.
 */
function setup(over: {
  maxUpdates?: number; firstDelayMs?: number; minIntervalMs?: number; sendId?: string | null; failEdit?: boolean | number; hangEdit?: boolean; sendGate?: Promise<void>;
  unlimited?: boolean; detailOf?: (detail: string) => string;
} = {}) {
  const c = clock();
  const writes: Array<{ at: number; op: 'send' | 'edit'; id?: string; text: string }> = [];
  const views: ProgressView[] = [];
  let refused = 0;
  const reporter = new ProgressReporter({
    firstDelayMs: over.firstDelayMs ?? 30000, maxUpdates: over.maxUpdates ?? 15, minIntervalMs: over.minIntervalMs ?? 15000,
    ...(over.detailOf ? { detailOf: over.detailOf } : {}),
    send: async (view) => {
      writes.push({ at: c.now(), op: 'send', text: renderProgressText(view) });
      views.push(view);
      await over.sendGate;
      const id = over.sendId === undefined ? 'om_1' : over.sendId;
      return id === null ? null : { id, unlimited: over.unlimited === true };
    },
    edit: async (id, view) => {
      writes.push({ at: c.now(), op: 'edit', id, text: renderProgressText(view) });
      views.push(view);
      if (over.hangEdit) await new Promise(() => {});
      // true: every rewrite is refused; a number: only that many
      if (over.failEdit === true || (typeof over.failEdit === 'number' && ++refused <= over.failEdit)) throw new Error('edit refused');
    },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  /** Lets the queued writes run, then advances the clock. */
  const advance = async (ms: number) => { c.advance(ms); await settle(); };
  return { c, writes, views, reporter, advance };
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
  assert.deepEqual(writes, [{ at: 30000, op: 'send', text: 'Working · 2steps · ⏱️30s\n· search\n· shell' }]);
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
  assert.equal(writes[1].text, 'Working · 2steps · ⏱️45s\n· shell\n· search');
});

test('the same tool run several times in a row takes one line', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  for (const name of ['shell', 'shell', 'shell', 'read', 'shell']) reporter.onEvent(tool(name));
  await advance(30000);
  assert.equal(writes[0].text, 'Working · 5steps · ⏱️30s\n· shell ×3\n· read\n· shell');
});

test('only the latest lines are shown; older steps are counted', async () => {
  const { writes, reporter, advance } = setup();
  reporter.start();
  for (let i = 1; i <= 9; i++) reporter.onEvent(tool(`t${i}`));
  await advance(30000);
  assert.equal(writes[0].text, 'Working · 9steps · ⏱️30s\n(3 earlier steps not shown)\n· t4\n· t5\n· t6\n· t7\n· t8\n· t9');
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
  for (const [state, word] of [['done', 'Completed'], ['stopped', 'Stopped'], ['failed', 'Failed']] as const) {
    const { writes, reporter, advance } = setup();
    reporter.start();
    for (const name of ['shell', 'read', 'shell']) reporter.onEvent(tool(name));
    await advance(30000);
    await advance(102000);
    await reporter.finish(state);
    assert.deepEqual(writes.at(-1), { at: 132000, op: 'edit', id: 'om_1', text: `${word} · 3steps · ⏱️132s` });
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
  assert.equal(writes[1].text, 'Completed · 2steps · ⏱️75s');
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
  assert.match(writes[2].text, /^Completed · 3steps/, 'a message left at "Working" above a finished answer would mislead');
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
    send: async () => { ops.push('send'); return { id: 'om_1', unlimited: false }; },
    edit: async (_id, view) => { ops.push(`edit ${view.status.split(' ')[0]}`); if (++n === 1) await new Promise(() => {}); },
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
  assert.deepEqual(ops, ['send', 'edit Working', 'edit Completed']);
});

test('a first message that arrives after the wait for it was given up is still kept current', async () => {
  // A slow connection, not a failed send: the message is on screen, and it is the only one.
  let arrive!: () => void;
  const { writes, reporter, advance } = setup({ sendGate: new Promise<void>((resolve) => { arrive = resolve; }) });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  await advance(10000); // the wait for the send is over
  reporter.onEvent(tool('read'));
  await advance(2000);
  arrive();
  await settle();
  await advance(15000);
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit']);
  assert.match(writes[1]!.text, /read/);
  await reporter.finish('done');
  assert.match(writes.at(-1)!.text, /^Completed/);
});

test('a first message that arrives late, after the turn is over, is closed and nothing else', async () => {
  let arrive!: () => void;
  const { writes, reporter, advance } = setup({ sendGate: new Promise<void>((resolve) => { arrive = resolve; }) });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  await advance(10000);
  void reporter.finish('done');
  await advance(2000);
  arrive();
  await settle();
  await advance(60000);
  assert.deepEqual(writes.map((w) => [w.op, w.text.split(' ')[0]]), [['send', 'Working'], ['edit', 'Completed']]);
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

test('time is given in whole seconds, and one step is "1step"', async () => {
  for (const [ms, text] of [[42000, '42s'], [60000, '60s'], [150400, '150s'], [3725000, '3725s']] as const) {
    const { writes, reporter, advance } = setup({ firstDelayMs: 0 });
    reporter.start();
    reporter.onEvent(tool('shell'));
    await advance(ms);
    await reporter.finish('done');
    assert.equal(writes.at(-1)!.text, `Completed · 1step · ⏱️${text}`);
  }
});

test('with a label, the message says which agent and model is at work while running; the closing line keeps it at its end', async () => {
  const { writes, views, reporter, advance } = setup();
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
    'Working · b · 1step · ⏱️30s',
    'Working · b:model-x · 2steps · ⏱️45s',
    'Completed · 2steps · ⏱️45s · b:model-x',
  ]);
  assert.deepEqual(views.map((v) => [v.status, v.label, v.ended]), [
    ['Working · b · 1step · ⏱️30s', 'b', false],
    ['Working · b:model-x · 2steps · ⏱️45s', 'b:model-x', false],
    ['Completed · 2steps · ⏱️45s', 'b:model-x', true],
  ]);
});

test('a surface that takes any number of rewrites is kept current: a new step shows within seconds, however many came before', async () => {
  const { writes, reporter, advance } = setup({ unlimited: true, maxUpdates: 15, firstDelayMs: 0 });
  reporter.start();
  for (let i = 0; i < 60; i++) {
    reporter.onEvent(tool(`tool-${i}`));
    await advance(3000);
  }
  assert.equal(writes.length, 60, 'no cap of 15, no growing gap');
  // The time in the status line is when the write was decided; the record's own time is when it went out.
  assert.deepEqual(writes.slice(0, 4).map((w) => w.text.split(' · ').at(-1)!.split('\n')[0]), ['⏱️0s', '⏱️3s', '⏱️6s', '⏱️9s']);
});

test('steps that arrive in a burst on such a surface are written together, not one write each', async () => {
  const { writes, reporter, advance } = setup({ unlimited: true, firstDelayMs: 0 });
  reporter.start();
  reporter.onEvent(tool('first'));
  await advance(100);
  for (let i = 0; i < 20; i++) { reporter.onEvent(tool(`burst-${i}`)); await advance(50); }
  await advance(3000);
  assert.deepEqual(writes.map((w) => w.text.split('\n')[0]), ['Working · 1step · ⏱️0s', 'Working · 21steps · ⏱️3s']);
});

test('on such a surface the clock keeps moving while a long step runs', async () => {
  const { writes, reporter, advance } = setup({ unlimited: true, firstDelayMs: 0 });
  reporter.start();
  reporter.onEvent(tool('long-build'));
  // In small steps: the send has to come back before the reporter knows the surface is unlimited.
  for (let i = 0; i < 35; i++) await advance(1000);
  assert.deepEqual(writes.map((w) => w.text.split('\n')[0]), [
    'Working · 1step · ⏱️0s', 'Working · 1step · ⏱️10s', 'Working · 1step · ⏱️20s', 'Working · 1step · ⏱️30s',
  ]);
});

test('a surface with few rewrites gets no clock ticks: each would use one of them up', async () => {
  const { writes, reporter, advance } = setup({ firstDelayMs: 0 });
  reporter.start();
  reporter.onEvent(tool('long-build'));
  await advance(600000);
  assert.equal(writes.length, 1);
});

test('even an unlimited surface is not rewritten for ever', async () => {
  const { writes, reporter, advance } = setup({ unlimited: true, firstDelayMs: 0 });
  reporter.start();
  reporter.onEvent(tool('stuck'));
  for (let i = 0; i < 24 * 360; i++) await advance(10_000);
  assert.equal(writes.length, 500);
  await reporter.finish('failed');
  assert.match(writes.at(-1)!.text, /^Failed · 1step/);
});

test('the closing view keeps the steps, for a surface that can still show them', async () => {
  const { views, reporter, advance } = setup({ unlimited: true, firstDelayMs: 0 });
  reporter.start();
  for (const name of ['shell', 'read', 'read']) reporter.onEvent(tool(name));
  await advance(5000);
  await reporter.finish('done');
  const last = views.at(-1)!;
  assert.deepEqual([last.ended, last.status], [true, 'Completed · 3steps · ⏱️5s']);
  assert.deepEqual(last.steps, [{ name: 'shell', count: 1 }, { name: 'read', count: 2 }]);
});

test('a detail is shown only when the caller says how; each call with one takes a line of its own', async () => {
  const withDetail = setup({ unlimited: true, firstDelayMs: 1000, detailOf: (detail) => detail.replace('SECRET', '***') });
  withDetail.reporter.start();
  withDetail.reporter.onEvent(tool('shell', 'start', 'npm test'));
  withDetail.reporter.onEvent(tool('shell', 'start', 'echo SECRET'));
  withDetail.reporter.onEvent(tool('todo'));
  withDetail.reporter.onEvent(tool('todo'));
  await withDetail.advance(1000);
  assert.deepEqual(withDetail.views[0].steps, [
    { name: 'shell', count: 1, detail: 'npm test' }, { name: 'shell', count: 1, detail: 'echo ***' }, { name: 'todo', count: 2 },
  ]);

  const without = setup({ unlimited: true, firstDelayMs: 1000 });
  without.reporter.start();
  without.reporter.onEvent(tool('shell', 'start', 'npm test'));
  without.reporter.onEvent(tool('shell', 'start', 'echo SECRET'));
  await without.advance(1000);
  assert.deepEqual(without.views[0].steps, [{ name: 'shell', count: 2 }]);
  assert.doesNotMatch(JSON.stringify(without.views), /npm test|SECRET/);
});

test('a detail that comes back empty is left out, and the call counts like one without', async () => {
  const { views, reporter, advance } = setup({ unlimited: true, firstDelayMs: 1000, detailOf: () => '' });
  reporter.start();
  reporter.onEvent(tool('shell', 'start', 'x'));
  reporter.onEvent(tool('shell', 'start', 'y'));
  await advance(1000);
  assert.deepEqual(views[0].steps, [{ name: 'shell', count: 2 }]);
});

test('a very long turn keeps the latest steps and counts the rest', async () => {
  const { views, reporter, advance } = setup({ unlimited: true, firstDelayMs: 1000 });
  reporter.start();
  for (let i = 0; i < 200; i++) reporter.onEvent(tool(`t${i}`));
  await advance(1000);
  const [view] = views;
  assert.equal(view.steps.length, 60);
  assert.equal(view.steps.at(-1)!.name, 't199');
  assert.equal(view.omitted, 140);
  assert.match(view.status, /^Working · 200steps/);
});

test('a progress message that reaches the screen only after the turn has ended is closed as soon as it is there', async () => {
  let open!: () => void;
  const { writes, reporter, advance } = setup({ sendGate: new Promise<void>((r) => { open = r; }) });
  reporter.start();
  reporter.onEvent(tool('shell'));
  await advance(30000);
  await advance(10000); // the send is given up
  await reporter.finish('done');
  assert.deepEqual(writes.map((w) => w.op), ['send'], 'nothing to close yet');

  open();
  await settle();
  assert.deepEqual(writes.map((w) => w.op), ['send', 'edit']);
  assert.match(writes[1].text, /^Completed · 1step/, 'not left at "Working" under the answer');
});

test('updates still waiting their turn when the turn ends are dropped: only the closing view follows', async () => {
  const c = clock();
  const ops: string[] = [];
  let release!: () => void;
  const held = new Promise<void>((r) => { release = r; });
  let edits = 0;
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxUpdates: 15, minIntervalMs: 0,
    send: async () => { ops.push('send'); return { id: 'card_1', unlimited: true }; },
    edit: async (_id, view) => { ops.push(`edit ${view.status.split(' · ')[0]} ${view.status.split(' · ').at(-2)}`); if (++edits === 1) await held; },
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  reporter.start();
  reporter.onEvent(tool('t1'));
  await settle();
  // Nine seconds in all: less than it takes for the held write to be given up.
  for (const name of ['t2', 't3', 't4']) {
    c.advance(3000);
    reporter.onEvent(tool(name));
    await settle();
  }
  const closed = reporter.finish('done');
  release();
  await settle();
  c.advance(2000);
  await closed;
  await settle();
  assert.deepEqual(ops, ['send', 'edit Working 2steps', 'edit Completed 4steps'], 'the views for 3 and 4 steps were overtaken by the end of the turn');
});

test('a tool name is shown as one short line, whatever the agent called its tool', async () => {
  const { views, reporter, advance } = setup({ unlimited: true, firstDelayMs: 1000 });
  reporter.start();
  reporter.onEvent(tool(`weird\nname\twith   breaks`));
  reporter.onEvent(tool('x'.repeat(300)));
  reporter.onEvent(tool('   '));
  await advance(1000);
  assert.deepEqual(views[0].steps.map((step) => step.name), ['weird name with breaks', `${'x'.repeat(39)}…`, 'tool']);
});

test('the caller is told when a detail is a shell command, and identical steps in a row are one line', async () => {
  const seen: Array<[string, string | undefined]> = [];
  const c = clock();
  const views: ProgressView[] = [];
  const reporter = new ProgressReporter({
    firstDelayMs: 1000, maxUpdates: 15, minIntervalMs: 0,
    detailOf: (detail, kind) => { seen.push([detail, kind]); return kind === 'command' ? detail.split(' ')[0]! : ''; },
    send: async (view) => { views.push(view); return { id: 'card_1', unlimited: true }; },
    edit: async () => {},
    now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
  });
  reporter.start();
  reporter.onEvent({ kind: 'tool', phase: 'start', name: 'run', detail: 'git status', detailKind: 'command' });
  reporter.onEvent({ kind: 'tool', phase: 'start', name: 'run', detail: 'git log', detailKind: 'command' });
  reporter.onEvent({ kind: 'tool', phase: 'start', name: 'run', detail: 'npm test', detailKind: 'command' });
  reporter.onEvent({ kind: 'tool', phase: 'start', name: 'read', detail: '/work/a.ts' });
  reporter.onEvent({ kind: 'tool', phase: 'start', name: 'read', detail: '/work/b.ts' });
  c.advance(1000);
  await settle();

  assert.deepEqual(seen, [['git status', 'command'], ['git log', 'command'], ['npm test', 'command'], ['/work/a.ts', undefined], ['/work/b.ts', undefined]]);
  assert.deepEqual(views[0].steps, [{ name: 'run', count: 2, detail: 'git' }, { name: 'run', count: 1, detail: 'npm' }, { name: 'read', count: 2 }]);
  assert.match(views[0].status, /^Working · 5steps/);
});

test('a surface that only shows steps is written when there is a new step, not to move a clock', async () => {
  const c = clock();
  const edits: ProgressView[] = [];
  const reporter = new ProgressReporter({
    firstDelayMs: 0, maxUpdates: 15, minIntervalMs: 15000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
    send: async () => ({ id: 'bubble', unlimited: true, stepsOnly: true }),
    edit: async (_id, view) => { edits.push(view); },
  });
  reporter.start();
  reporter.onEvent(tool('Read'));
  await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 60; i++) { c.advance(60_000); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(edits.length, 0, 'an hour without a new step is an hour without a write');
  reporter.onEvent(tool('Edit'));
  for (let i = 0; i < 4; i++) { c.advance(3000); await new Promise((resolve) => setImmediate(resolve)); }
  assert.equal(edits.length, 1, 'and the next step is still written');
});

test('the last view says how the turn ended', async () => {
  for (const end of ['done', 'stopped', 'failed'] as const) {
    const c = clock();
    const edits: ProgressView[] = [];
    const reporter = new ProgressReporter({
      firstDelayMs: 0, maxUpdates: 15, minIntervalMs: 15000, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer,
      send: async () => ({ id: 'x', unlimited: true }),
      edit: async (_id, view) => { edits.push(view); },
    });
    reporter.start();
    reporter.onEvent(tool('Read'));
    await Promise.resolve();
    await reporter.finish(end);
    assert.equal(edits.at(-1)!.ended, true);
    assert.equal(edits.at(-1)!.end, end);
  }
});
