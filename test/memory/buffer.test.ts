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
    assert.ok(logged.some((line) => line.includes('Flush failed')), 'an automatic flush failure is logged, not thrown');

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
