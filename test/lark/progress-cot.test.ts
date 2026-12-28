// Progress as Feishu's own "thinking" bubble (the message_cot interface). The interface is not in the
// public documentation: the requests here are the ones two open-source bridges make to it, and what
// these tests pin is that the connector makes the same ones. Whether a tenant may call it is found
// out at run time, and progress then goes back to the card.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProgressView } from '../../src/app/progress-reporter.js';
import { ProgressCot } from '../../src/infra/lark/progress-cot.js';

interface Call { method: string; url: string; params?: Record<string, unknown>; data?: any }
interface Event { event_type: string; content: any; timestamp: number }

function setup(opts: { fail?: (call: Call, n: number) => unknown; hang?: (call: Call) => boolean; slow?: (call: Call) => number; createTimeoutMs?: number } = {}) {
  const calls: Call[] = [];
  /** The requests Feishu accepted: what is really in the bubble. */
  const delivered: Call[] = [];
  const lines: string[] = [];
  const clock = { now: 1_800_000_000_000 };
  let created = 0;
  const client = {
    request: async (req: Call) => {
      calls.push(req);
      if (opts.hang?.(req)) return new Promise(() => {});
      const wait = opts.slow?.(req) ?? 0;
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const failure = opts.fail?.(req, calls.length);
      if (failure) throw failure;
      delivered.push(req);
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') { created++; return { code: 0, data: { cot_id: `cot_${created}`, message_id: `om_cot_${created}` } }; }
      return { code: 0 };
    },
  };
  const cot = new ProgressCot({ client: () => client, log: (line) => lines.push(line), now: () => clock.now, apiTimeoutMs: 50, createTimeoutMs: opts.createTimeoutMs ?? 50, retryDelayMs: 1 });
  const inBubble = (): Event[] => delivered.filter((c) => c.method === 'PUT')
    .flatMap((c) => (c.data.events as Array<{ event_type: string; content: string; timestamp: number }>).map((e) => ({ ...e, content: JSON.parse(e.content) })));
  const events = (from = 0): Event[] => calls.slice(from).filter((c) => c.method === 'PUT')
    .flatMap((c) => (c.data.events as Array<{ event_type: string; content: string; timestamp: number }>).map((e) => ({ ...e, content: JSON.parse(e.content) })));
  return { cot, calls, delivered, lines, clock, events, inBubble };
}

const view = (steps: ProgressView['steps'], over: Partial<ProgressView> = {}): ProgressView => ({
  status: `Working · a:m · ${steps.reduce((n, s) => n + s.count, 0)}steps · ⏱️5s`, label: 'a:m', steps, omitted: 0, ended: false, ...over,
});
const refused = (code: number, status = 400) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { code, msg: 'no' } } });
const types = (events: Event[]): string[] => events.map((e) => e.event_type);
const isCreate = (call: Call): boolean => call.method === 'POST' && call.url.endsWith('/message_cot');
const isWithdraw = (call: Call): boolean => call.method === 'DELETE' && call.url.startsWith('/open-apis/im/v1/messages/');
const isComplete = (call: Call): boolean => call.url.includes('/complete/');
/** Waits for something that happens after `open` has come back. */
async function eventually(what: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!what() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
}

test('opening creates the bubble as a reply to the question and starts a run in it', async () => {
  const { cot, calls, events } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view([{ name: 'shell', count: 1, detail: 'npm test' }]));

  assert.deepEqual(handle, { id: 'cot:cot_1', unlimited: true, stepsOnly: true });
  assert.deepEqual({ method: calls[0]!.method, url: calls[0]!.url, params: calls[0]!.params, data: calls[0]!.data }, {
    method: 'POST', url: '/open-apis/im/v1/message_cot', params: { receive_id_type: 'chat_id' },
    data: { receive_id: 'oc_chat', origin_message_id: 'om_question' },
  });
  const put = calls[1]!;
  assert.equal(put.method, 'PUT');
  assert.equal(put.url, '/open-apis/im/v1/message_cot');
  assert.equal(put.data.cot_id, 'cot_1');
  assert.equal(put.data.message_id, 'om_cot_1');
  const sent = events();
  assert.deepEqual(types(sent).slice(0, 2), ['RUN_STARTED', 'REASONING_START']);
  assert.equal(typeof sent[0]!.content.threadId, 'string');
  assert.equal(typeof sent[0]!.content.runId, 'string');
});

test('without a name for who is at work the first line says that work is under way', async () => {
  const { cot, events } = setup();
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }], { label: null }));
  assert.equal(events().find((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')!.content.delta, 'Working');
});

test('who is at work is the first thing in the bubble, and each step is a tool call under it', async () => {
  const { cot, events } = setup();
  await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view([{ name: 'shell', count: 1, detail: 'npm test' }, { name: 'Read', count: 1 }]));

  const sent = events();
  const head = sent.filter((e) => e.event_type.startsWith('REASONING_MESSAGE'));
  assert.deepEqual(types(head), ['REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT', 'REASONING_MESSAGE_END']);
  assert.equal(head[0]!.content.role, 'reasoning');
  // Only who: the line stays when the turn is over, and the bubble says itself whether it is running.
  assert.equal(head[1]!.content.delta, 'a:m');
  const starts = sent.filter((e) => e.event_type === 'TOOL_CALL_START');
  assert.deepEqual(starts.map((e) => e.content.title), ['shell · npm test', 'Read']);
  assert.deepEqual(starts.map((e) => e.content.toolCallName), ['shell', 'Read']);
  assert.deepEqual(starts.map((e) => e.content.icon), ['bash', 'read']);
  assert.ok(starts.every((e) => e.content.parentMessageId === head[0]!.content.messageId), 'the steps hang under the first line');
  assert.equal(new Set(starts.map((e) => e.content.toolCallId)).size, 2);
  // Every call that was started is also closed, so that the bubble does not wait for arguments.
  assert.deepEqual(sent.filter((e) => e.event_type === 'TOOL_CALL_END').map((e) => e.content.toolCallId), starts.map((e) => e.content.toolCallId));
});

test('the step that is running stays open; it is settled when the next one starts', async () => {
  const { cot, calls, events } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'shell', count: 1, detail: 'npm ci' }, { name: 'shell', count: 1, detail: 'npm test' }]));
  const first = events();
  const ids = first.filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.toolCallId);
  assert.deepEqual(first.filter((e) => e.event_type === 'TOOL_CALL_RESULT').map((e) => e.content.toolCallId), [ids[0]], 'only the earlier one is settled');
  const result = first.find((e) => e.event_type === 'TOOL_CALL_RESULT')!;
  assert.equal(result.content.role, 'tool');
  assert.equal(typeof result.content.messageId, 'string');
  assert.deepEqual(JSON.parse(result.content.content), { type: 'text', text: 'done' });

  const before = calls.length;
  await cot.update(handle!.id, view([{ name: 'shell', count: 1, detail: 'npm ci' }, { name: 'shell', count: 1, detail: 'npm test' }, { name: 'Edit', count: 1 }]));
  const second = events(before);
  assert.deepEqual(types(second), ['TOOL_CALL_RESULT', 'TOOL_CALL_START', 'TOOL_CALL_END']);
  assert.equal(second[0]!.content.toolCallId, ids[1]);
  assert.equal(second[1]!.content.title, 'Edit');
  assert.equal(second[1]!.content.icon, 'write');
});

test('only what is new is sent: a view with nothing new makes no request', async () => {
  const { cot, calls } = setup();
  const steps = [{ name: 'shell', count: 1, detail: 'npm test' }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  const before = calls.length;
  await cot.update(handle!.id, view(steps, { status: 'Working · a:m · 1step · ⏱️15s' }));
  await cot.update(handle!.id, view(steps, { status: 'Working · a:m · 1step · ⏱️25s' }));
  assert.equal(calls.length, before);
});

test('the same step several times in a row is as many tool calls, also when the count grows later', async () => {
  const { cot, calls, events } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'Read', count: 2 }]));
  assert.equal(events().filter((e) => e.event_type === 'TOOL_CALL_START').length, 2);
  const before = calls.length;
  await cot.update(handle!.id, view([{ name: 'Read', count: 4 }, { name: 'Grep', count: 1 }]));
  assert.deepEqual(events(before).filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.title), ['Read', 'Read', 'Grep']);
});

test('steps that are no longer listed are counted as sent', async () => {
  const { cot, calls, events } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }]));
  const before = calls.length;
  // The oldest step dropped off the list; one new step came.
  await cot.update(handle!.id, view([{ name: 'b', count: 1 }, { name: 'c', count: 1 }], { omitted: 1 }));
  assert.deepEqual(events(before).filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.title), ['c']);
});

test('what an event carries is a JSON string of at most 4096 characters; a long title is cut', async () => {
  const { cot, calls } = setup();
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'shell', count: 1, detail: 'x'.repeat(9000) }]));
  const raw = calls.filter((c) => c.method === 'PUT').flatMap((c) => c.data.events as Array<{ event_type: string; content: string; timestamp: number }>);
  assert.ok(raw.every((e) => typeof e.content === 'string' && e.content.length <= 4096));
  assert.ok(raw.every((e) => Number.isInteger(e.timestamp) && e.timestamp > 1_000_000_000_000), 'timestamps are milliseconds');
  const title = JSON.parse(raw.find((e) => e.event_type === 'TOOL_CALL_START')!.content).title as string;
  assert.ok([...title].length <= 200, `title of ${[...title].length} characters`);
});

test('events keep their order: timestamps never go back, also within one millisecond', async () => {
  const { cot, calls } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  await cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }]));
  const stamps = calls.filter((c) => c.method === 'PUT').flatMap((c) => (c.data.events as Array<{ timestamp: number }>).map((e) => e.timestamp));
  assert.deepEqual(stamps, [...stamps].sort((x, y) => x - y));
  assert.equal(new Set(stamps).size, stamps.length, 'no two events share a timestamp');
});

test('no request carries more than 50 events, however many steps there are', async () => {
  const { cot, calls } = setup();
  const many = Array.from({ length: 40 }, (_, i) => ({ name: `tool${i}`, count: 1 }));
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(many));
  await cot.update(handle!.id, view([...many, ...many], { status: 'Completed · 80steps · ⏱️9s', ended: true, end: 'done' }));
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.ok(puts.every((c) => c.data.events.length <= 50), puts.map((c) => c.data.events.length).join(','));
});

test('inside a topic the bubble is told to stay in the topic', async () => {
  const { cot, calls } = setup();
  await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question', thread_id: 'omt_topic' }, view([{ name: 'a', count: 1 }]));
  assert.deepEqual(calls[0]!.data, { receive_id: 'oc_chat', origin_message_id: 'om_question', reply_in_thread: true });
});

test('a turn that ends well closes the run: the last step is settled, the closing line is shown, the run is finished', async () => {
  const { cot, calls, events } = setup();
  const steps = [{ name: 'shell', count: 1, detail: 'npm test' }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  const before = calls.length;
  await cot.update(handle!.id, view(steps, { status: 'Completed · 1step · ⏱️42s', ended: true, end: 'done' }));

  const closing = events(before);
  assert.equal(closing[0]!.event_type, 'TOOL_CALL_RESULT');
  assert.equal(closing.find((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')!.content.delta, 'Completed · 1step · ⏱️42s');
  assert.deepEqual(types(closing).slice(-2), ['REASONING_END', 'RUN_FINISHED']);
  assert.equal(closing.at(-1)!.content.status, 'done');
  assert.equal(calls.some((c) => c.url.includes('/complete/')), false, 'a finished run needs no further call');
});

test('a turn the user stopped closes its bubble as finished, with a last line that says it was stopped', async () => {
  // Nothing went wrong: the user asked for it. "Task failed" over it would say otherwise.
  const { cot, calls, events } = setup();
  const steps = [{ name: 'shell', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  const before = calls.length;
  await cot.update(handle!.id, view(steps, { status: 'Stopped · 1step · ⏱️9s', ended: true, end: 'stopped' }));

  const closing = events(before);
  assert.equal(closing.find((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')!.content.delta, 'Stopped · 1step · ⏱️9s');
  assert.deepEqual(types(closing).slice(-2), ['REASONING_END', 'RUN_FINISHED']);
  assert.equal(closing.at(-1)!.content.status, 'done');
  assert.equal(calls.some((c) => c.url.includes('/complete/')), false);
});

test('a turn that failed ends the bubble as an error', async () => {
  const { cot, calls, events } = setup();
  const steps = [{ name: 'shell', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  const before = calls.length;
  await cot.update(handle!.id, view(steps, { status: 'Failed · 1step · ⏱️9s', ended: true, end: 'failed' }));

  assert.equal(events(before).some((e) => e.event_type === 'RUN_FINISHED'), false);
  assert.equal(events(before).find((e) => e.event_type === 'REASONING_MESSAGE_CONTENT')!.content.delta, 'Failed · 1step · ⏱️9s');
  const complete = calls.at(-1)!;
  assert.deepEqual({ method: complete.method, url: complete.url, params: complete.params }, {
    method: 'POST', url: '/open-apis/im/v1/message_cot/complete/cot_1', params: { message_id: 'om_cot_1', reason: 'error' },
  });
});

test('nothing is written to a bubble after it was closed', async () => {
  const { cot, calls } = setup();
  const steps = [{ name: 'a', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  await cot.update(handle!.id, view(steps, { status: 'Completed · 1step · ⏱️1s', ended: true, end: 'done' }));
  const before = calls.length;
  await cot.update(handle!.id, view([...steps, { name: 'late', count: 1 }]));
  assert.equal(calls.length, before);
});

test('an app that may not use the interface gets no bubble, is told why once, and is not asked again for ten minutes', async () => {
  const { cot, calls, lines, clock } = setup({ fail: (call) => (call.method === 'POST' ? refused(99991672, 403) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.equal(calls.length, 1);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /code 99991672/);
  assert.match(lines[0]!, /10 minutes/);

  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.equal(calls.length, 1, 'not asked again');
  clock.now += 10 * 60_000 + 1;
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  assert.equal(calls.length, 2, 'asked again after the pause');
});

test('a refusal that may be about one message only stops the bubble for that turn; two in a row stop it for ten minutes', async () => {
  // The question was withdrawn before the bubble was created: that says nothing about the next turn.
  let refuse = true;
  const { cot, calls, lines } = setup({ fail: (call) => (refuse && call.method === 'POST' ? refused(230011) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat', reply_to: 'om_withdrawn' }, view([{ name: 'a', count: 1 }])), null);
  assert.doesNotMatch(lines.join('\n'), /10 minutes/);
  refuse = false;
  assert.notEqual(await cot.open({ chat_id: 'oc_other' }, view([{ name: 'a', count: 1 }])), null, 'the next turn gets its bubble');

  refuse = true;
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  assert.match(lines.at(-1)!, /10 minutes/);
  const before = calls.length;
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  assert.equal(calls.length, before, 'not asked again after two refusals in a row');
});

test('an answer with an error code and no HTTP error is a refusal too', async () => {
  const calls: Call[] = [];
  const cot = new ProgressCot({ client: () => ({ request: async (req: Call) => { calls.push(req); return { code: 230099, msg: 'not supported' }; } }), log: () => {} });
  for (let i = 0; i < 3; i++) assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.equal(calls.length, 2);
});

test('a connection failure or a timeout gives no bubble this time and is tried again the next time', async () => {
  const hung = setup({ hang: (call) => call.method === 'POST' });
  assert.equal(await hung.cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  const broken = setup({ fail: (call, n) => (n === 1 ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : null) });
  assert.equal(await broken.cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.notEqual(await broken.cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null, 'no pause after a failure that says nothing about permission');
});

test('a bubble that was created and cannot be written to is withdrawn: it would stand as failed above the progress that takes its place', async () => {
  const { cot, calls } = setup({ fail: (call) => (call.method === 'PUT' ? refused(230001) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.deepEqual(calls.filter(isWithdraw).map((c) => c.url), ['/open-apis/im/v1/messages/om_cot_1']);
  assert.equal(calls.filter(isComplete).length, 0, 'a message that is gone needs no closing');
});

test('a bubble that cannot be written to and cannot be withdrawn either is closed, not left thinking', async () => {
  const { cot, calls } = setup({ fail: (call) => (call.method === 'PUT' || isWithdraw(call) ? refused(230001) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  const complete = calls.at(-1)!;
  assert.equal(complete.url, '/open-apis/im/v1/message_cot/complete/cot_1');
  assert.equal(complete.params!.reason, 'error');
});

test('a write that fails while the turn runs is reported, and the bubble can still be closed', async () => {
  let failing = false;
  const { cot, calls } = setup({ fail: (call) => (failing && call.method === 'PUT' ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : null) });
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  failing = true;
  await assert.rejects(cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }])));
  failing = false;
  await cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }], { status: 'Completed · 2steps · ⏱️3s', ended: true, end: 'done' }));
  const last = calls.at(-1)!.data.events as Array<{ event_type: string }>;
  assert.equal(last.at(-1)!.event_type, 'RUN_FINISHED');
});

test('a closing that cannot be written as events is made by the closing call', async () => {
  let failing = false;
  const { cot, calls } = setup({ fail: (call) => (failing && call.method === 'PUT' ? refused(230001) : null) });
  const steps = [{ name: 'a', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  failing = true;
  await cot.update(handle!.id, view(steps, { status: 'Completed · 1step · ⏱️3s', ended: true, end: 'done' })).catch(() => {});
  const complete = calls.at(-1)!;
  assert.equal(complete.url, '/open-apis/im/v1/message_cot/complete/cot_1');
  assert.equal(complete.params!.reason, 'done');
});

test('which picture a step gets goes by what kind of tool it is', async () => {
  const { cot, events } = setup();
  await cot.open({ chat_id: 'oc_chat' }, view([
    { name: 'Bash', count: 1 }, { name: 'exec_command', count: 1 }, { name: 'apply_patch', count: 1 }, { name: 'Write', count: 1 },
    { name: 'view_file', count: 1 }, { name: 'WebSearch', count: 1 }, { name: 'Glob', count: 1 }, { name: 'TodoWrite', count: 1 }, { name: 'mcp__x__y', count: 1 },
  ]));
  assert.deepEqual(events().filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => e.content.icon),
    ['bash', 'bash', 'write', 'write', 'read', 'search', 'search', 'task', 'default']);
});

test('the run is finished under the ids it was started with', async () => {
  const { cot, events } = setup();
  const steps = [{ name: 'a', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view(steps));
  await cot.update(handle!.id, view(steps, { status: 'Completed · 1step · ⏱️1s', ended: true, end: 'done' }));
  const started = events().find((e) => e.event_type === 'RUN_STARTED')!.content;
  const finished = events().find((e) => e.event_type === 'RUN_FINISHED')!.content;
  assert.equal(finished.threadId, started.threadId);
  assert.equal(finished.runId, started.runId);
});

test('a write that failed loses nothing and settles nothing twice: what the bubble holds in the end is every step, each started once and finished once', async () => {
  let failing = false;
  const { cot, inBubble } = setup({ fail: (call) => (failing && call.method === 'PUT' ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : null) });
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  failing = true;
  await cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }])).catch(() => {});
  failing = false;
  await cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }, { name: 'c', count: 1 }], { status: 'Completed · 3steps · ⏱️3s', ended: true, end: 'done' }));

  const got = inBubble();
  const started = got.filter((e) => e.event_type === 'TOOL_CALL_START');
  assert.deepEqual(started.map((e) => e.content.title), ['a', 'b', 'c']);
  const startedIds = started.map((e) => e.content.toolCallId);
  const settledIds = got.filter((e) => e.event_type === 'TOOL_CALL_RESULT').map((e) => e.content.toolCallId);
  assert.deepEqual([...settledIds].sort(), [...startedIds].sort(), 'every step that was started is finished, and nothing else is');
  assert.equal(new Set(startedIds).size, 3);
});

test('a step keeps its id when its write is repeated', async () => {
  let failing = false;
  const { cot, calls } = setup({ fail: (call) => (failing && call.method === 'PUT' ? Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }) : null) });
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  const both = view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }]);
  failing = true;
  await cot.update(handle!.id, both).catch(() => {});
  failing = false;
  await cot.update(handle!.id, both);
  const idsOf = (call: Call): string[] => (call.data.events as Array<{ event_type: string; content: string }>).filter((e) => e.event_type === 'TOOL_CALL_START').map((e) => JSON.parse(e.content).toolCallId);
  const puts = calls.filter((c) => c.method === 'PUT');
  assert.deepEqual(idsOf(puts.at(-1)!), idsOf(puts.at(-2)!));
});

test('a bubble that takes long to create is waited for: it is the progress of its turn, and nothing takes its place', async () => {
  // Longer than any other request may take: creating is the one request whose outcome decides what is on screen.
  const { cot, calls, events } = setup({ slow: (call) => (isCreate(call) ? 120 : 0), createTimeoutMs: 2000 });
  const handle = await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view([{ name: 'a', count: 1 }]));
  assert.deepEqual(handle, { id: 'cot:cot_1', unlimited: true, stepsOnly: true });
  assert.ok(types(events()).includes('RUN_STARTED'));
  assert.equal(calls.filter((c) => isWithdraw(c) || isComplete(c)).length, 0);
});

test('by default a bubble is waited for well beyond the few seconds a slow connection takes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let answer!: (value: unknown) => void;
  const calls: Call[] = [];
  const client = { request: async (req: Call) => {
    calls.push(req);
    if (isCreate(req)) return new Promise((resolve) => { answer = resolve; });
    return { code: 0 };
  } };
  const cot = new ProgressCot({ client: () => client, log: () => {} });
  const opening = cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  // What was measured on a slow connection was 7 seconds; the limit before was 4.
  t.mock.timers.tick(15_000);
  answer({ code: 0, data: { cot_id: 'cot_1', message_id: 'om_cot_1' } });
  assert.notEqual(await opening, null);
  assert.equal(calls.filter(isWithdraw).length, 0);
});

test('a bubble that Feishu created after the wait for it was given up is withdrawn: what took its place is the only progress on screen', async () => {
  const { cot, calls } = setup({ slow: (call) => (isCreate(call) ? 120 : 0) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  await eventually(() => calls.some(isWithdraw));
  assert.deepEqual(calls.filter(isWithdraw).map((c) => c.url), ['/open-apis/im/v1/messages/om_cot_1']);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls.filter(isComplete).length, 0, 'a message that is gone needs no closing');
});

test('a late bubble that cannot be withdrawn is closed, so that it does not go on showing as running', async () => {
  const { cot, calls, lines } = setup({ slow: (call) => (isCreate(call) ? 120 : 0), fail: (call) => (isWithdraw(call) ? refused(230026) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  await eventually(() => calls.some(isComplete));
  const complete = calls.find(isComplete);
  assert.ok(complete, 'the late bubble is closed');
  assert.equal(complete.params!.reason, 'error');
  // It stays in the chat, as failed, next to what took its place: the log has to say why there are two.
  assert.match(lines.join('\n'), /could not be withdrawn \(code 230026\)/);
});

test('a late bubble that can be neither withdrawn nor closed is named in the log', async () => {
  const { cot, lines } = setup({ slow: (call) => (isCreate(call) ? 120 : 0), fail: (call) => (isWithdraw(call) || isComplete(call) ? refused(230026) : null) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  await eventually(() => lines.some((line) => /could not be closed/.test(line)));
  assert.match(lines.join('\n'), /could not be closed \(code 230026\)/);
});

test('two creations in a row that got no answer stop the bubble for ten minutes; one alone does not', async () => {
  let hanging = true;
  const { cot, calls, lines, clock } = setup({ hang: (call) => hanging && isCreate(call) });
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.doesNotMatch(lines.join('\n'), /10 minutes/);
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.match(lines.at(-1)!, /timed out/);
  assert.match(lines.at(-1)!, /10 minutes/);
  const before = calls.length;
  assert.equal(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.equal(calls.length, before, 'no turn waits for a bubble while the interface does not answer');
  hanging = false;
  clock.now += 10 * 60_000 + 1;
  assert.notEqual(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null, 'asked again after the pause');
});

test('one creation without an answer, then one that works: the count starts over', async () => {
  let hanging = true;
  const { cot, lines } = setup({ hang: (call) => hanging && isCreate(call) });
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  hanging = false;
  assert.notEqual(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  hanging = true;
  await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  assert.doesNotMatch(lines.join('\n'), /10 minutes/);
});

test('a bubble that took long to appear is noted in the log, with how long', async () => {
  const state = { clock: null as null | { now: number } };
  const { cot, lines, clock } = setup({ slow: (call) => { if (isCreate(call)) state.clock!.now += 7300; return 0; } });
  state.clock = clock;
  assert.notEqual(await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }])), null);
  assert.match(lines.join('\n'), /took 7s/);
  const quick = setup();
  await quick.cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  assert.deepEqual(quick.lines, [], 'nothing is logged about a bubble that came at once');
});

test('a closing that fails altogether is tried once more', async () => {
  let failures = 2;
  const { cot, calls } = setup({ fail: (call) => {
    if (call.method === 'PUT' && failures === 2) return refused(230001);
    if (call.url.includes('/complete/') && failures-- === 2) return Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    return null;
  } });
  // The opening must get through: failures start with the closing.
  failures = 0;
  const steps = [{ name: 'a', count: 1 }];
  const handle = await cot.open({ chat_id: 'oc_chat' }, view(steps));
  failures = 2;
  await cot.update(handle!.id, view(steps, { status: 'Completed · 1step · ⏱️3s', ended: true, end: 'done' })).catch(() => {});
  assert.equal(calls.filter((c) => c.url.includes('/complete/')).length, 2);
});

test('a turn that ran hundreds of steps since the last write shows the latest of them and closes in a few requests', async () => {
  const { cot, calls, events } = setup();
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'Read', count: 1 }]));
  const before = calls.length;
  await cot.update(handle!.id, view([{ name: 'Read', count: 400 }, { name: 'Edit', count: 1 }], { status: 'Completed · 401steps · ⏱️900s', ended: true, end: 'done' }));
  assert.ok(calls.length - before <= 3, `${calls.length - before} requests`);
  const started = events(before).filter((e) => e.event_type === 'TOOL_CALL_START');
  assert.ok(started.length <= 15, `${started.length} steps written at once`);
  assert.equal(started.at(-1)!.content.title, 'Edit', 'the latest step is among them');
});

test('a bubble that is still open is not forgotten for one that was closed', async () => {
  const { cot } = setup();
  const live = await cot.open({ chat_id: 'oc_live' }, view([{ name: 'a', count: 1 }]));
  for (let i = 0; i < 520; i++) {
    const other = await cot.open({ chat_id: `oc_${i}` }, view([{ name: 'a', count: 1 }]));
    await cot.update(other!.id, view([{ name: 'a', count: 1 }], { status: 'Completed · 1step · ⏱️1s', ended: true, end: 'done' }));
  }
  await cot.update(live!.id, view([{ name: 'a', count: 1 }], { status: 'Completed · 1step · ⏱️1s', ended: true, end: 'done' }));
});

test('when the connector shuts down, bubbles that are still open are closed and closings under way are waited for', async () => {
  const { cot, calls } = setup({ slow: (call) => (call.method === 'PUT' && String(JSON.stringify(call.data)).includes('RUN_FINISHED') ? 30 : 0) });
  const open = await cot.open({ chat_id: 'oc_running' }, view([{ name: 'a', count: 1 }]));
  const closing = await cot.open({ chat_id: 'oc_closing' }, view([{ name: 'a', count: 1 }]));
  // One turn is just being closed by its own reporter; the other is still running.
  const underWay = cot.update(closing!.id, view([{ name: 'a', count: 1 }], { status: 'Completed · 1step · ⏱️1s', ended: true, end: 'done' }));
  await cot.shutdown(1000);
  await underWay;

  const completes = calls.filter((c) => c.url.includes('/complete/'));
  assert.deepEqual(completes.map((c) => [c.url.split('/').pop(), c.params!.reason]), [['cot_1', 'error']], 'the bubble of the running turn is closed as interrupted; the other closed by itself');
  assert.ok(calls.some((c) => c.method === 'PUT' && JSON.stringify(c.data).includes('RUN_FINISHED')), 'the closing under way went through');
  // The bubble that was closed here takes nothing more.
  const before = calls.length;
  await cot.update(open!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }]));
  assert.equal(calls.length, before);
});

test('shutting down does not wait longer than it is given', async () => {
  const { cot } = setup({ hang: (call) => call.url.includes('/complete/') });
  await cot.open({ chat_id: 'oc_running' }, view([{ name: 'a', count: 1 }]));
  const started = Date.now();
  await cot.shutdown(60);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started}ms`);
});

test('a closing whose last write went through is not closed a second time because an earlier write failed', async () => {
  let failNext = false;
  const { cot, calls } = setup({ fail: (call) => {
    if (failNext && call.method === 'PUT') { failNext = false; return Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
    return null;
  } });
  const handle = await cot.open({ chat_id: 'oc_chat' }, view([{ name: 'a', count: 1 }]));
  failNext = true;
  // The write of the missing step fails, the closing write after it succeeds.
  await cot.update(handle!.id, view([{ name: 'a', count: 1 }, { name: 'b', count: 1 }], { status: 'Completed · 2steps · ⏱️3s', ended: true, end: 'done' })).catch(() => {});
  assert.equal(calls.some((c) => c.url.includes('/complete/')), false, 'the run was finished by its own events');
});

// The bubble is written through a request of its own, past the transport that checks everything else.
test('a step whose text names everyone does not carry a mention of everyone into the bubble', async () => {
  const { cot, calls } = setup();
  await cot.open({ chat_id: 'oc_chat', reply_to: 'om_question' }, view([{ name: 'shell', count: 1, detail: 'echo <at user_id="all">所有人</at> <at id=all></at>' }]));
  const sent = JSON.stringify(calls.map((c) => c.data ?? null));
  assert.match(sent, /echo/);
  assert.doesNotMatch(sent, /<at[^>]*all/i);
});
