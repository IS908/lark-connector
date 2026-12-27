// Ported from codex-lark-plugin v2.22.0: scripts/conversation-buffer-smoke.ts
// The first test is the reference smoke script wrapped in one node:test case; its body is left unindented so it diffs
// cleanly against the source. The tests after it were added for lark-connector.
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { appConfig } from '../../src/config.js';
import {
  ConversationBuffer,
  type BufferedMessage,
  type ConversationFlushRequest,
} from '../../src/infra/memory/buffer.js';
import type { FlushGate } from '../../src/infra/memory/flush-gate.js';

const HOUR_MS = 60 * 60 * 1000;

function message(text: string, extra: Partial<BufferedMessage> = {}): BufferedMessage {
  return { role: 'user', senderId: 'ou_a', text, timestamp: '2026-07-13T00:00:00.000Z', ...extra };
}
const texts = (buffer: ConversationBuffer, chatId: string): string[] => buffer.getMessages(chatId).map((m) => m.text);

/** Lets promise continuations that follow a fake timer callback run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function withFakeTimers(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      await run();
    } finally {
      mock.timers.reset();
    }
  };
}

/** Silences the buffer's own stderr lines for one test and returns what was logged. */
function captureStderr(t: { after(fn: () => void): void }): string[] {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  t.after(() => { console.error = original; });
  return lines;
}

test('conversation-buffer smoke', async () => {
const buffer = new ConversationBuffer();
const requests: any[] = [];
buffer.setFlushHandler(async (request) => {
  requests.push(request);
  return { summary: `summary for ${request.messages.length}` };
});

buffer.record('oc_buffer', {
  role: 'user',
  senderId: 'ou_a',
  text: 'thread one message',
  timestamp: '2026-07-13T00:00:00.000Z',
  threadId: 'omt_one',
});
buffer.record('oc_buffer', {
  role: 'user',
  senderId: 'ou_b',
  text: 'thread two message',
  timestamp: '2026-07-13T00:01:00.000Z',
  threadId: 'omt_two',
});

let result = await buffer.flushNow('oc_buffer', { threadId: 'omt_one', reason: 'manual' });
assert.equal(result.status, 'flushed');
assert.equal(result.messageCount, 1);
assert.equal(result.summary, 'summary for 1');
assert.equal(requests.at(-1).threadId, 'omt_one');
assert.equal(requests.at(-1).reason, 'manual');
assert.deepEqual(buffer.getMessages('oc_buffer').map((message) => message.text), ['thread two message']);

buffer.setFlushHandler(async () => {
  throw new Error('distillation failed');
});
await assert.rejects(
  () => buffer.flushNow('oc_buffer', { threadId: 'omt_two', reason: 'new_session' }),
  /distillation failed/,
);
assert.deepEqual(buffer.getMessages('oc_buffer').map((message) => message.text), ['thread two message']);

buffer.setFlushHandler(async (request) => {
  requests.push(request);
  return { summary: 'commit gate summary' };
});
await assert.rejects(
  () => buffer.flushNow('oc_buffer', {
    threadId: 'omt_two',
    reason: 'new_session',
    commitBeforeRemove: async () => {
      throw new Error('boundary commit failed');
    },
  }),
  /boundary commit failed/,
);
assert.deepEqual(buffer.getMessages('oc_buffer').map((message) => message.text), ['thread two message']);

let releaseFlush!: () => void;
buffer.setFlushHandler(async () => {
  await new Promise<void>((resolve) => {
    releaseFlush = resolve;
  });
  return { summary: 'done' };
});
const firstFlush = buffer.flushNow('oc_buffer', { reason: 'manual' });
result = await buffer.flushNow('oc_buffer', { reason: 'manual' });
assert.equal(result.status, 'busy');
assert.equal(result.messageCount, 1);
releaseFlush();
result = await firstFlush;
assert.equal(result.status, 'flushed');
assert.deepEqual(buffer.getMessages('oc_buffer'), []);

result = await buffer.flushNow('oc_buffer', { reason: 'manual' });
assert.equal(result.status, 'empty');
assert.equal(result.messageCount, 0);
});

// ── Added for lark-connector ──

test('flushing an empty buffer does not call the handler', async () => {
  const buffer = new ConversationBuffer();
  let calls = 0;
  buffer.setFlushHandler(async () => { calls += 1; });

  assert.deepEqual(await buffer.flushNow('oc_never_seen', { reason: 'manual' }), { status: 'empty', messageCount: 0 });
  assert.deepEqual(await buffer.flushNow('oc_never_seen', { threadId: 'omt_x', reason: 'new_session' }), { status: 'empty', messageCount: 0 });

  // A chat that has messages, but none in the requested thread, is empty for that thread.
  buffer.record('oc_some', message('main chat line'));
  assert.deepEqual(await buffer.flushNow('oc_some', { threadId: 'omt_other', reason: 'manual' }), { status: 'empty', messageCount: 0 });
  assert.equal(calls, 0);
  assert.deepEqual(texts(buffer, 'oc_some'), ['main chat line']);
  buffer.stop();
});

test('flushing an empty buffer without a handler is still just empty', async () => {
  const buffer = new ConversationBuffer();
  assert.deepEqual(await buffer.flushNow('oc_none'), { status: 'empty', messageCount: 0 });
});

test('a flush with messages but no handler fails and keeps the messages', async (t) => {
  captureStderr(t);
  const buffer = new ConversationBuffer();
  buffer.record('oc_nohandler', message('kept'));
  await assert.rejects(() => buffer.flushNow('oc_nohandler', { reason: 'manual' }), /flush handler is not configured/);
  assert.deepEqual(texts(buffer, 'oc_nohandler'), ['kept']);
  buffer.stop();
});

test('a failed flush keeps the messages and re-arms the timer', withFakeTimers(async () => {
  const original = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const buffer = new ConversationBuffer();
    const requests: ConversationFlushRequest[] = [];
    let failing = true;
    buffer.setFlushHandler(async (request) => {
      requests.push(request);
      if (failing) throw new Error('agent unavailable');
      return { summary: 'ok' };
    });
    buffer.record('oc_retry', message('one'));
    buffer.record('oc_retry', message('two'));

    // Manual flush fails: the error reaches the caller and nothing is dropped.
    await assert.rejects(() => buffer.flushNow('oc_retry', { reason: 'manual' }), /agent unavailable/);
    assert.deepEqual(texts(buffer, 'oc_retry'), ['one', 'two']);

    // The inactivity timer was re-armed by the failure: it fires one full period later, fails again, and re-arms again.
    mock.timers.tick(appConfig.inactivityHours * HOUR_MS - 1);
    await settle();
    assert.equal(requests.length, 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].reason, 'auto');
    assert.deepEqual(texts(buffer, 'oc_retry'), ['one', 'two']);
    assert.ok(logged.some((line) => /flush failed/.test(line)), 'an automatic flush failure is logged, not thrown');

    // The next automatic attempt succeeds and empties the buffer; no timer is left behind.
    failing = false;
    mock.timers.tick(appConfig.inactivityHours * HOUR_MS);
    await settle();
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].messages.map((m) => m.text), ['one', 'two']);
    assert.deepEqual(buffer.getMessages('oc_retry'), []);
    mock.timers.tick(appConfig.inactivityHours * HOUR_MS * 3);
    await settle();
    assert.equal(requests.length, 3, 'an emptied buffer must not keep a flush timer');
  } finally {
    console.error = original;
  }
}));

test('a rejected commitBeforeRemove counts as a failed flush', async (t) => {
  captureStderr(t);
  const buffer = new ConversationBuffer();
  buffer.setFlushHandler(async () => ({ summary: 'written' }));
  buffer.record('oc_commit', message('kept'));
  let seen: unknown;
  await assert.rejects(() => buffer.flushNow('oc_commit', {
    reason: 'new_session',
    commitBeforeRemove: async (result) => {
      seen = result;
      throw new Error('commit failed');
    },
  }), /commit failed/);
  assert.deepEqual(seen, { summary: 'written' });
  assert.deepEqual(texts(buffer, 'oc_commit'), ['kept']);
  buffer.stop();
});

test('messages recorded while a flush is running are kept for the next flush', async (t) => {
  captureStderr(t);
  const buffer = new ConversationBuffer();
  const requests: ConversationFlushRequest[] = [];
  let release!: () => void;
  buffer.setFlushHandler(async (request) => {
    requests.push(request);
    if (requests.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    return { summary: `summary ${requests.length}` };
  });
  buffer.record('oc_overlap', message('before 1'));
  buffer.record('oc_overlap', message('before 2'));

  const first = buffer.flushNow('oc_overlap', { reason: 'manual' });
  buffer.record('oc_overlap', message('during 1'));
  buffer.record('oc_overlap', message('during 2', { threadId: 'omt_t' }));
  assert.deepEqual(texts(buffer, 'oc_overlap'), ['before 1', 'before 2', 'during 1', 'during 2']);
  release();

  assert.deepEqual(await first, { status: 'flushed', messageCount: 2, summary: 'summary 1' });
  assert.deepEqual(requests[0].messages.map((m) => m.text), ['before 1', 'before 2'], 'the handler saw a snapshot');
  assert.deepEqual(texts(buffer, 'oc_overlap'), ['during 1', 'during 2']);

  assert.deepEqual(await buffer.flushNow('oc_overlap', { reason: 'manual' }), { status: 'flushed', messageCount: 2, summary: 'summary 2' });
  assert.deepEqual(requests[1].messages.map((m) => m.text), ['during 1', 'during 2']);
  assert.deepEqual(buffer.getMessages('oc_overlap'), []);
  buffer.stop();
});

test('messages recorded during a flush that fails are kept together with the originals', async (t) => {
  captureStderr(t);
  const buffer = new ConversationBuffer();
  let fail!: (err: Error) => void;
  buffer.setFlushHandler(() => new Promise((_resolve, reject) => { fail = reject; }));
  buffer.record('oc_overlap_fail', message('before'));
  const flush = buffer.flushNow('oc_overlap_fail', { reason: 'auto' });
  buffer.record('oc_overlap_fail', message('during'));
  fail(new Error('timeout'));
  await assert.rejects(flush, /timeout/);
  assert.deepEqual(texts(buffer, 'oc_overlap_fail'), ['before', 'during']);
  buffer.stop();
});

test('messages kept across a flush still get an inactivity timer', withFakeTimers(async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const buffer = new ConversationBuffer();
    const requests: ConversationFlushRequest[] = [];
    let release!: () => void;
    buffer.setFlushHandler(async (request) => {
      requests.push(request);
      if (requests.length === 1) await new Promise<void>((resolve) => { release = resolve; });
    });
    buffer.record('oc_rearm', message('before'));
    const first = buffer.flushNow('oc_rearm', { reason: 'manual' });
    buffer.record('oc_rearm', message('during'));
    release();
    await first;

    mock.timers.tick(appConfig.inactivityHours * HOUR_MS);
    await settle();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].reason, 'auto');
    assert.deepEqual(requests[1].messages.map((m) => m.text), ['during']);
    assert.deepEqual(buffer.getMessages('oc_rearm'), []);
  } finally {
    console.error = original;
  }
}));

test('auto flush fires after the configured inactivity and every new message restarts the wait', withFakeTimers(async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const buffer = new ConversationBuffer();
    const requests: ConversationFlushRequest[] = [];
    buffer.setFlushHandler(async (request) => { requests.push(request); });
    buffer.record('oc_auto', message('first', { threadId: 'omt_a' }));
    mock.timers.tick(appConfig.inactivityHours * HOUR_MS - 1000);
    buffer.record('oc_auto', message('second'));
    mock.timers.tick(appConfig.inactivityHours * HOUR_MS - 1000);
    await settle();
    assert.equal(requests.length, 0);
    mock.timers.tick(1000);
    await settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].reason, 'auto');
    assert.equal(requests[0].threadId, undefined, 'the automatic flush covers the whole chat');
    assert.deepEqual(requests[0].messages.map((m) => m.text), ['first', 'second']);
    assert.deepEqual(buffer.getMessages('oc_auto'), []);
  } finally {
    console.error = original;
  }
}));

test('an inactivity period too long for one timer is clamped instead of firing at once', () => {
  // Node turns a delay above 2^31-1 ms into 1 ms, so the delay handed to setTimeout is what matters.
  const realSet = globalThis.setTimeout;
  const delays: Array<number | undefined> = [];
  globalThis.setTimeout = ((handler: () => void, delay?: number) => {
    delays.push(delay);
    return realSet(handler, 1_000_000);
  }) as unknown as typeof setTimeout;
  const saved = appConfig.inactivityHours;
  try {
    const buffer = new ConversationBuffer();
    (appConfig as { inactivityHours: number }).inactivityHours = 10_000;
    buffer.record('oc_long', message('hello'));
    (appConfig as { inactivityHours: number }).inactivityHours = 3;
    buffer.record('oc_long', message('again'));
    buffer.stop();
    assert.deepEqual(delays, [2_147_483_647, 3 * HOUR_MS]);
  } finally {
    globalThis.setTimeout = realSet;
    (appConfig as { inactivityHours: number }).inactivityHours = saved;
  }
});

test('stop() cancels every timer', withFakeTimers(async () => {
  const buffer = new ConversationBuffer();
  let calls = 0;
  buffer.setFlushHandler(async () => { calls += 1; });
  buffer.record('oc_stop_a', message('a'));
  buffer.record('oc_stop_b', message('b'));
  buffer.record('oc_stop_b', message('b thread', { threadId: 'omt_b' }));

  buffer.stop();
  mock.timers.tick(appConfig.inactivityHours * HOUR_MS * 10);
  await settle();
  assert.equal(calls, 0);
  assert.deepEqual(texts(buffer, 'oc_stop_a'), ['a'], 'stop() does not discard buffered messages');

  // Nothing arms a timer after stop(): not a new message, not a failed flush.
  buffer.record('oc_stop_a', message('late'));
  buffer.setFlushHandler(async () => { calls += 1; throw new Error('late failure'); });
  const original = console.error;
  console.error = () => {};
  try {
    await assert.rejects(() => buffer.flushNow('oc_stop_b', { reason: 'manual' }), /late failure/);
  } finally {
    console.error = original;
  }
  assert.equal(calls, 1);
  mock.timers.tick(appConfig.inactivityHours * HOUR_MS * 10);
  await settle();
  assert.equal(calls, 1);
  buffer.stop();
}));

test('stop() clears each real timer it armed', () => {
  // Unref'd timers do not show up as active resources, so count them at the source.
  const realSet = globalThis.setTimeout;
  const realClear = globalThis.clearTimeout;
  const live = new Set<unknown>();
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const handle = realSet(...args);
    live.add(handle);
    return handle;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
    live.delete(handle);
    realClear(handle);
  }) as typeof clearTimeout;
  try {
    const buffer = new ConversationBuffer();
    for (let i = 0; i < 5; i++) {
      buffer.record(`oc_real_${i}`, message('x'));
      buffer.record(`oc_real_${i}`, message('y'));
    }
    assert.equal(live.size, 5, 'one timer per chat, replaced on every message');
    buffer.stop();
    assert.equal(live.size, 0);
    buffer.record('oc_real_late', message('z'));
    assert.equal(live.size, 0);
  } finally {
    globalThis.setTimeout = realSet;
    globalThis.clearTimeout = realClear;
  }
});

test('a thread flush removes only that thread\'s messages', async (t) => {
  captureStderr(t);
  const buffer = new ConversationBuffer();
  const requests: ConversationFlushRequest[] = [];
  buffer.setFlushHandler(async (request) => {
    requests.push(request);
    return { summary: `${request.messages.length} lines` };
  });
  buffer.record('oc_threads', message('main 1'));
  buffer.record('oc_threads', message('t1 a', { threadId: 'omt_1' }));
  buffer.record('oc_threads', message('t2 a', { threadId: 'omt_2' }));
  buffer.record('oc_threads', message('t1 b', { threadId: 'omt_1', role: 'assistant', senderId: 'bot' }));
  buffer.record('oc_other_chat', message('other chat', { threadId: 'omt_1' }));

  assert.deepEqual(
    await buffer.flushNow('oc_threads', { threadId: 'omt_1', reason: 'agent_switch' }),
    { status: 'flushed', messageCount: 2, summary: '2 lines' },
  );
  assert.equal(requests[0].chatId, 'oc_threads');
  assert.equal(requests[0].threadId, 'omt_1');
  assert.equal(requests[0].reason, 'agent_switch');
  assert.deepEqual(requests[0].messages.map((m) => m.text), ['t1 a', 't1 b']);
  assert.deepEqual(texts(buffer, 'oc_threads'), ['main 1', 't2 a']);
  assert.deepEqual(texts(buffer, 'oc_other_chat'), ['other chat'], 'the same thread id in another chat is untouched');

  // A flush without a thread id takes everything that is left in the chat.
  assert.deepEqual(await buffer.flushNow('oc_threads', { reason: 'manual' }), { status: 'flushed', messageCount: 2, summary: '2 lines' });
  assert.equal(requests[1].threadId, undefined);
  assert.deepEqual(buffer.getMessages('oc_threads'), []);
  buffer.stop();
});

test('clear() drops one chat and its timer', withFakeTimers(async () => {
  const buffer = new ConversationBuffer();
  let calls = 0;
  buffer.setFlushHandler(async () => { calls += 1; });
  buffer.record('oc_clear', message('x'));
  buffer.clear('oc_clear');
  assert.deepEqual(buffer.getMessages('oc_clear'), []);
  mock.timers.tick(appConfig.inactivityHours * HOUR_MS * 2);
  await settle();
  assert.equal(calls, 0);
}));

test('an automatic flush that fails is tried again soon, at growing intervals, and never later than a full period', withFakeTimers(async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const MINUTE = 60_000;
    const period = appConfig.inactivityHours * HOUR_MS;
    const buffer = new ConversationBuffer();
    const attempts: number[] = [];
    let clock = 0;
    let failing = true;
    buffer.setFlushHandler(async () => {
      attempts.push(clock);
      if (failing) throw new Error('the summary ran out of time');
      return { summary: 'ok' };
    });
    const pass = async (ms: number): Promise<void> => { clock += ms; mock.timers.tick(ms); await settle(); };
    buffer.record('oc_backoff', message('one'));

    await pass(period);
    assert.equal(attempts.length, 1, 'the first attempt comes after the quiet period');
    await pass(15 * MINUTE - 1);
    assert.equal(attempts.length, 1);
    await pass(1);
    assert.equal(attempts.length, 2, 'the second a quarter of an hour later, not a whole period later');
    await pass(30 * MINUTE);
    assert.equal(attempts.length, 3, 'then twice as long');
    await pass(60 * MINUTE);
    assert.equal(attempts.length, 4);
    // However often it fails, the wait is never longer than the quiet period itself.
    for (let i = 0; i < 6; i++) await pass(period);
    const gaps = attempts.slice(1).map((at, i) => at - attempts[i]!);
    assert.ok(Math.max(...gaps) <= period, `longest wait ${Math.max(...gaps)}`);
    assert.deepEqual(texts(buffer, 'oc_backoff'), ['one'], 'nothing is lost meanwhile');

    // A success ends it: the next trouble starts with a short wait again.
    failing = false;
    await pass(period);
    assert.deepEqual(buffer.getMessages('oc_backoff'), []);
    failing = true;
    buffer.record('oc_backoff', message('two'));
    const before = attempts.length;
    await pass(period);
    assert.equal(attempts.length, before + 1);
    await pass(15 * MINUTE);
    assert.equal(attempts.length, before + 2);
    buffer.stop();
  } finally {
    console.error = original;
  }
}));

test('a flush that worked, whoever asked for it, ends the count of failures', withFakeTimers(async () => {
  const original = console.error;
  console.error = () => {};
  try {
    const MINUTE = 60_000;
    const period = appConfig.inactivityHours * HOUR_MS;
    const buffer = new ConversationBuffer();
    let attempts = 0;
    let failing = true;
    buffer.setFlushHandler(async () => {
      attempts++;
      if (failing) throw new Error('the summary ran out of time');
      return { summary: 'ok' };
    });
    const pass = async (ms: number): Promise<void> => { mock.timers.tick(ms); await settle(); };
    buffer.record('oc_reset', message('one'));
    await pass(period);
    await pass(15 * MINUTE);
    await pass(30 * MINUTE);
    assert.equal(attempts, 3, 'three failures in a row');
    failing = false;
    await buffer.flushNow('oc_reset', { reason: 'manual' });
    failing = true;
    buffer.record('oc_reset', message('two'));
    await pass(period);
    const before = attempts;
    await pass(15 * MINUTE);
    assert.equal(attempts, before + 1, 'the next trouble is retried after a quarter of an hour, not after an hour');
    buffer.stop();
  } finally {
    console.error = original;
  }
}));

// ---- Added for lark-connector: archiving waits for a machine that is awake and online ----

const MINUTE = 60_000;

/** A buffer on a clock the test moves, with a gate the test answers for. */
function gated(t: { after(fn: () => void): void }, over: { online?: () => boolean; disturbed?: () => string | null } = {}) {
  const lines = captureStderr(t);
  const clock = { now: 1_800_000_000_000 };
  const watches = { started: 0, stopped: 0 };
  const probes = { count: 0 };
  const gate: FlushGate = {
    online: async () => { probes.count++; return over.online ? over.online() : true; },
    watch: () => {
      watches.started++;
      let done = false;
      const stop = (): void => { if (!done) { done = true; watches.stopped++; } };
      return { stop, disturbed: async () => { stop(); return over.disturbed ? over.disturbed() : null; } };
    },
  };
  const buffer = new ConversationBuffer({ gate, now: () => clock.now });
  const attempts: number[] = [];
  const state = { failing: false };
  buffer.setFlushHandler(async () => {
    attempts.push(clock.now);
    if (state.failing) throw new Error('Antigravity: timeout (no result within 300s)');
    return { summary: 'ok' };
  });
  /** Time passes with the machine awake: the timers and the clock move together, a few seconds at a time. */
  const pass = async (ms: number): Promise<void> => {
    for (let left = ms; left > 0; left -= 10_000) {
      const step = Math.min(left, 10_000);
      clock.now += step;
      mock.timers.tick(step);
      await settle();
    }
  };
  /** The lid is closed for `ms`: the clock moves on, the timers do not. */
  const sleep = (ms: number): void => { clock.now += ms; };
  return { buffer, attempts, state, lines, clock, watches, probes, pass, sleep };
}
const period = (): number => appConfig.inactivityHours * HOUR_MS;

test('a flush that comes due while there is no network waits for it, and is no failure', withFakeTimers(async () => {
  const t = { after: (fn: () => void) => cleanup.push(fn) };
  const cleanup: Array<() => void> = [];
  try {
    let online = false;
    const { buffer, attempts, lines, pass } = gated(t, { online: () => online });
    buffer.record('oc_offline', message('one'));
    await pass(period());
    assert.equal(attempts.length, 0, 'nothing is started with no network');
    assert.equal(buffer.archiveState('oc_offline').waitingFor, 'no network');
    // Looked at again after a minute, then after two.
    await pass(MINUTE);
    await pass(2 * MINUTE);
    assert.equal(attempts.length, 0);
    assert.equal(lines.filter((line) => /put off/.test(line)).length, 1, 'said once, not at every look');
    online = true;
    await pass(4 * MINUTE);
    assert.equal(attempts.length, 1, 'started once the network is back');
    assert.deepEqual(buffer.getMessages('oc_offline'), []);
    assert.equal(lines.filter((line) => /flush failed/.test(line)).length, 0);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a flush whose time came while the machine slept is not started the moment it wakes, but a minute later', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, attempts, probes, pass, sleep } = gated({ after: (fn) => cleanup.push(fn) });
    buffer.record('oc_asleep', message('one'));
    await pass(period() - MINUTE);
    sleep(8 * HOUR_MS);
    // What is left of the timer runs out right after the wake-up: by the clock it is hours late.
    await pass(MINUTE);
    assert.equal(attempts.length, 0, 'the network is not up yet at that moment, whatever a probe says');
    assert.equal(probes.count, 0);
    assert.equal(buffer.archiveState('oc_asleep').waitingFor, 'the machine was asleep');
    await pass(MINUTE - 1);
    assert.equal(attempts.length, 0);
    await pass(1);
    assert.equal(attempts.length, 1);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a probe that never gets through does not keep a conversation from being archived for ever', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    // A network on which the probe's address is blocked, say: the summary itself may work all the same.
    const { buffer, attempts, pass } = gated({ after: (fn) => cleanup.push(fn) }, { online: () => false });
    buffer.record('oc_blocked', message('one'));
    await pass(period());
    await pass(30 * MINUTE);
    assert.equal(attempts.length, 0, 'half an hour is waited');
    await pass(30 * MINUTE);
    assert.equal(attempts.length, 1, 'then it is tried regardless');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a message that arrives while the network is looked for starts the quiet period over', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    let answer!: (online: boolean) => void;
    const lines = captureStderr({ after: (fn) => cleanup.push(fn) });
    const gate: FlushGate = {
      online: () => new Promise<boolean>((resolve) => { answer = resolve; }),
      watch: () => ({ stop() {}, disturbed: async () => null }),
    };
    const buffer = new ConversationBuffer({ gate });
    let attempts = 0;
    buffer.setFlushHandler(async () => { attempts++; return { summary: 'ok' }; });
    buffer.record('oc_race', message('one'));
    mock.timers.tick(period());
    await settle();
    buffer.record('oc_race', message('two'));
    answer(true);
    await settle();
    assert.equal(attempts, 0, 'the conversation is going on: nothing is archived now');
    mock.timers.tick(period() - 1);
    await settle();
    assert.equal(attempts, 0);
    mock.timers.tick(1);
    await settle();
    answer(true);
    await settle();
    assert.equal(attempts, 1);
    assert.equal(lines.filter((line) => /flush failed/.test(line)).length, 0);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a flush that failed because the machine slept or lost its network under it is tried again within a minute, not a quarter of an hour later', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    let disturbed: string | null = 'the machine was asleep meanwhile';
    const { buffer, attempts, state, watches, pass } = gated({ after: (fn) => cleanup.push(fn) }, { disturbed: () => disturbed });
    state.failing = true;
    buffer.record('oc_disturbed', message('one'));
    await pass(period());
    assert.equal(attempts.length, 1);
    await pass(MINUTE - 1);
    assert.equal(attempts.length, 1);
    await pass(1);
    assert.equal(attempts.length, 2, 'a minute later');
    await pass(2 * MINUTE);
    assert.equal(attempts.length, 3, 'then twice as long: a machine that keeps dropping out does not get a summary run a minute');
    // The same failure with the machine awake and online all along is the agent's: that waits as before.
    disturbed = null;
    await pass(4 * MINUTE);
    assert.equal(attempts.length, 4);
    await pass(8 * MINUTE);
    assert.equal(attempts.length, 4, 'not after minutes any more');
    state.failing = false;
    await pass(period());
    assert.deepEqual(buffer.getMessages('oc_disturbed'), []);
    assert.equal(watches.stopped, watches.started, 'every run that was watched is let go of');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a failed automatic flush is one line in the log: why, what got in its way, and when it is tried again', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, state, lines, pass } = gated({ after: (fn) => cleanup.push(fn) }, { disturbed: () => 'the network was gone' });
    state.failing = true;
    buffer.record('oc_line', message('a secret plan'));
    buffer.record('oc_line', message('another line'));
    await pass(period());
    const failed = lines.filter((line) => /flush failed/.test(line));
    assert.deepEqual(failed, ['[buffer] automatic flush failed for chat oc_line (2 messages): Antigravity: timeout (no result within 300s); the network was gone; next attempt in 1min']);
    assert.doesNotMatch(lines.join('\n'), /secret plan/);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('without a gate the failure is one line too, and the waits are the ones there were', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const lines = captureStderr({ after: (fn) => cleanup.push(fn) });
    const buffer = new ConversationBuffer();
    buffer.setFlushHandler(async () => { throw Object.assign(new Error('boom\n  at somewhere'), { response: { status: 502 } }); });
    buffer.record('oc_plain', message('one'));
    mock.timers.tick(period());
    await settle();
    assert.deepEqual(lines.filter((line) => /flush failed/.test(line)), ['[buffer] automatic flush failed for chat oc_plain (1 messages): boom at somewhere (HTTP 502); next attempt in 15min']);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('what is waiting to be archived, why, and since which failure can be asked for', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, state, clock, pass } = gated({ after: (fn) => cleanup.push(fn) });
    assert.deepEqual(buffer.archiveState('oc_state'), { pending: 0 });
    buffer.record('oc_state', message('one'));
    assert.deepEqual(buffer.archiveState('oc_state'), { pending: 1 });
    state.failing = true;
    await pass(period());
    const failedAt = clock.now;
    assert.deepEqual(buffer.archiveState('oc_state'), {
      pending: 1,
      lastFailure: { at: failedAt, reason: 'Antigravity: timeout (no result within 300s)' },
      nextAttemptAt: failedAt + 15 * MINUTE,
    });
    state.failing = false;
    await pass(15 * MINUTE);
    assert.deepEqual(buffer.archiveState('oc_state'), { pending: 0 }, 'a flush that worked leaves nothing to tell');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('with no network the first look comes a minute later, the next after two', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, probes, pass } = gated({ after: (fn) => cleanup.push(fn) }, { online: () => false });
    buffer.record('oc_looks', message('one'));
    await pass(period());
    assert.equal(probes.count, 1);
    await pass(MINUTE - 10_000);
    assert.equal(probes.count, 1);
    await pass(10_000);
    assert.equal(probes.count, 2, 'after one minute');
    await pass(MINUTE);
    assert.equal(probes.count, 2);
    await pass(MINUTE);
    assert.equal(probes.count, 3, 'then after two');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a timer that is a few seconds late is not taken for a sleep; one that is most of a minute late is', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const busy = gated({ after: (fn) => cleanup.push(fn) });
    busy.buffer.record('oc_busy', message('one'));
    await busy.pass(period() - 10_000);
    busy.sleep(20_000); // a machine under load, not a closed lid
    await busy.pass(10_000);
    assert.equal(busy.attempts.length, 1);
    busy.buffer.stop();

    const slept = gated({ after: (fn) => cleanup.push(fn) });
    slept.buffer.record('oc_slept', message('one'));
    await slept.pass(period() - 10_000);
    slept.sleep(40_000);
    await slept.pass(10_000);
    assert.equal(slept.attempts.length, 0);
    slept.buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a message that arrives while a flush is put off ends the waiting: the next time is a new one, said again and looked at from the start', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    let online = false;
    const { buffer, attempts, lines, probes, pass } = gated({ after: (fn) => cleanup.push(fn) }, { online: () => online });
    buffer.record('oc_again', message('one'));
    await pass(period());
    await pass(MINUTE);
    assert.equal(buffer.archiveState('oc_again').waitingFor, 'no network');
    // The person is back and writes: the conversation goes on, nothing waits for a network any more.
    online = true;
    buffer.record('oc_again', message('two'));
    assert.deepEqual(buffer.archiveState('oc_again'), { pending: 2 });
    await pass(period() - MINUTE);
    assert.equal(attempts.length, 0, 'a whole quiet period from the new message');
    // The next night: offline again when the time comes.
    online = false;
    const before = probes.count;
    await pass(MINUTE);
    assert.equal(lines.filter((line) => /put off/.test(line)).length, 2, 'the second time is said too');
    await pass(MINUTE);
    assert.equal(probes.count, before + 2, 'and looked at again after one minute, not after four');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a manual flush that fails while an automatic one is put off ends the waiting too', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, state, pass } = gated({ after: (fn) => cleanup.push(fn) }, { online: () => false });
    buffer.record('oc_manual', message('one'));
    await pass(period());
    assert.equal(buffer.archiveState('oc_manual').waitingFor, 'no network');
    state.failing = true;
    await assert.rejects(() => buffer.flushNow('oc_manual', { reason: 'manual' }));
    assert.equal(buffer.archiveState('oc_manual').waitingFor, undefined, 'what is armed now is a whole quiet period, not a wait for the network');
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('a message that arrives while a flush runs keeps the conversation going: when that flush fails, the next comes a quiet period later, not a minute later', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const lines = captureStderr({ after: (fn) => cleanup.push(fn) });
    const clock = { now: 1_800_000_000_000 };
    let fail!: (err: Error) => void;
    const gate: FlushGate = { online: async () => true, watch: () => ({ stop() {}, disturbed: async () => 'the network was gone' }) };
    const buffer = new ConversationBuffer({ gate, now: () => clock.now });
    let attempts = 0;
    buffer.setFlushHandler(() => { attempts++; return new Promise((_, reject) => { fail = reject; }); });
    const pass = async (ms: number): Promise<void> => {
      for (let left = ms; left > 0; left -= 10_000) { const step = Math.min(left, 10_000); clock.now += step; mock.timers.tick(step); await settle(); }
    };
    buffer.record('oc_talking', message('one'));
    await pass(period());
    assert.equal(attempts, 1);
    buffer.record('oc_talking', message('two'));
    fail(new Error('Antigravity: timeout (no result within 300s)'));
    await settle();
    assert.match(lines.join('\n'), /next attempt in 3h/);
    await pass(period() - 10_000);
    assert.equal(attempts, 1);
    await pass(10_000);
    assert.equal(attempts, 2);
    buffer.stop();
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));

test('after a flush that worked nothing of the earlier failure is told, also once new turns wait', withFakeTimers(async () => {
  const cleanup: Array<() => void> = [];
  try {
    const { buffer, state, pass } = gated({ after: (fn) => cleanup.push(fn) });
    buffer.record('oc_healed', message('one'));
    state.failing = true;
    await pass(period());
    assert.ok(buffer.archiveState('oc_healed').lastFailure);
    state.failing = false;
    await pass(15 * MINUTE);
    buffer.record('oc_healed', message('two'));
    assert.deepEqual(buffer.archiveState('oc_healed'), { pending: 1 });
    // The same after the chat was cleared with a failure on record.
    state.failing = true;
    await pass(period());
    buffer.clear('oc_healed');
    buffer.record('oc_healed', message('three'));
    assert.deepEqual(buffer.archiveState('oc_healed'), { pending: 1 });
    buffer.stop();
    assert.equal(buffer.archiveState('oc_healed').nextAttemptAt, undefined);
  } finally {
    cleanup.forEach((fn) => fn());
  }
}));
