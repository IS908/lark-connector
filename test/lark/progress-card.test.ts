// The progress message as a card: what it looks like, how it is created, sent and kept current,
// and what happens when the card API is not available.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProgressView } from '../../src/app/progress-reporter.js';
import { buildProgressCard, ProgressCards } from '../../src/infra/lark/progress-card.js';
import type { ReplyRequest } from '../../src/infra/lark/reply-sender.js';

const view = (over: Partial<ProgressView> = {}): ProgressView => ({
  status: 'Working · b:model-x · 2steps · ⏱️40s', label: 'b:model-x', omitted: 0, ended: false,
  steps: [{ name: 'Bash', count: 1, detail: 'npm test' }, { name: 'Read', count: 3 }],
  ...over,
});

interface Call { api: string; payload: any }
type Outcome = 'ok' | 'hang' | { code: number } | { status: number } | Error;
/**
 * A card API whose calls can be made to fail. `script.batch = ['ok', new Error('x')]` makes the first
 * batch update work and the second fail; calls beyond the script work.
 */
function setup(over: {
  script?: { create?: Outcome[]; batch?: Outcome[]; full?: Outcome[]; patch?: Outcome[] };
  send?: (request: ReplyRequest) => { sentCount: number; isError?: boolean; messageIds?: string[] };
  noPatch?: boolean;
} = {}) {
  const calls: Call[] = [];
  const sent: ReplyRequest[] = [];
  const logs: string[] = [];
  let now = 1_000_000;
  let cardSeq = 0;
  const script = { create: [...(over.script?.create ?? [])], batch: [...(over.script?.batch ?? [])], full: [...(over.script?.full ?? [])], patch: [...(over.script?.patch ?? [])] };
  const play = async (queue: Outcome[]): Promise<void> => {
    const outcome = queue.shift() ?? 'ok';
    if (outcome === 'ok') return;
    if (outcome === 'hang') return new Promise<void>(() => {});
    if (outcome instanceof Error) throw outcome;
    if ('code' in outcome) throw Object.assign(new Error('Request failed with status code 400'), { response: { status: 400, data: { code: outcome.code, msg: 'refused, app_secret=abc' } } });
    throw Object.assign(new Error(`Request failed with status code ${outcome.status}`), { response: { status: outcome.status } });
  };
  const client = {
    cardkit: { v1: { card: {
      create: async (payload: any) => { calls.push({ api: 'create', payload }); await play(script.create); return { code: 0, data: { card_id: `card_${++cardSeq}` } }; },
      batchUpdate: async (payload: any) => { calls.push({ api: 'batchUpdate', payload }); await play(script.batch); return { code: 0 }; },
      update: async (payload: any) => { calls.push({ api: 'update', payload }); await play(script.full); return { code: 0 }; },
    } } },
  };
  const cards = new ProgressCards({
    client: () => client,
    sendReply: async (request) => {
      sent.push(request);
      const result = over.send ? over.send(request) : { sentCount: 1, messageIds: [`om_card_${sent.length}`] };
      return { statusText: result.isError ? 'failed' : 'sent', ...result };
    },
    ...(over.noPatch ? {} : { patchCard: async (messageId: string, card: object) => { calls.push({ api: 'patch', payload: { messageId, card } }); await play(script.patch); } }),
    log: (line) => logs.push(line),
    now: () => now,
    apiTimeoutMs: 30,
    retryDelayMs: 1,
  });
  return { cards, calls, sent, logs, advance: (ms: number) => { now += ms; } };
}
const denied: Outcome = { code: 99991672 };
const target = { chat_id: 'oc_1', reply_to: 'om_user', thread_id: 'omt_topic' };
const texts = (card: any): string[] => JSON.stringify(card).match(/"content":"((?:[^"\\]|\\.)*)"/g) ?? [];

test('the card: a status line, and the steps folded away under a panel named after who is at work', () => {
  const card = buildProgressCard(view()) as any;

  assert.equal(card.schema, '2.0');
  assert.equal(card.config.update_multi, true);
  assert.equal(card.config.streaming_mode, undefined, 'streaming mode would stop the card from being forwarded and close by itself after ten minutes');
  assert.equal(card.config.summary.content, 'Working · b:model-x · 2steps · ⏱️40s');
  const [status, panel] = card.body.elements;
  assert.deepEqual([status.tag, status.element_id, status.text.tag, status.text.content], ['div', 'status', 'plain_text', 'Working · b:model-x · 2steps · ⏱️40s']);
  assert.deepEqual([panel.tag, panel.expanded, panel.header.title.tag, panel.header.title.content], ['collapsible_panel', false, 'plain_text', 'Steps · b:model-x']);
  const [steps] = panel.elements;
  assert.deepEqual([steps.tag, steps.element_id, steps.text.tag], ['div', 'steps', 'plain_text']);
  assert.equal(steps.text.content, '· Bash · npm test\n· Read ×3');
});

test('everything that came from outside is plain text: nothing in a command can become a link, a mention or formatting', () => {
  const card = buildProgressCard(view({ steps: [{ name: 'Bash', count: 1, detail: 'echo "<at id=all></at> [x](http://evil.test) **b**"' }] }));
  const tags = JSON.stringify(card).match(/"tag":"[a-z_]+"/g) ?? [];
  assert.equal(tags.some((t) => /markdown|lark_md/.test(t)), false, tags.join(' '));
  assert.ok(texts(card).some((t) => t.includes('<at id=all>')), 'shown as written, as text');
});

test('a step that ran the same thing several times in a row says how often', () => {
  const card = buildProgressCard(view({ steps: [{ name: 'run_command', count: 3, detail: 'git status' }, { name: 'search_web', count: 2 }] })) as any;
  assert.equal(card.body.elements[1].elements[0].text.content, '· run_command · git status ×3\n· search_web ×2');
});

test('without a label the panel is just "Steps"; steps that were dropped are counted; no steps at all still makes a card', () => {
  const card = buildProgressCard(view({ label: null, omitted: 140, steps: [{ name: 't199', count: 1 }] })) as any;
  assert.equal(card.body.elements[1].header.title.content, 'Steps');
  assert.equal(card.body.elements[1].elements[0].text.content, '(140 earlier steps not shown)\n· t199');
  const empty = buildProgressCard(view({ steps: [] })) as any;
  assert.equal(empty.body.elements[1].elements[0].text.content, '(no steps)');
});

test('the card stays well under the size a card may have, however long the steps are', () => {
  const steps = Array.from({ length: 60 }, (_, i) => ({ name: `tool_${i}`, count: 1, detail: '命'.repeat(120) }));
  assert.ok(Buffer.byteLength(JSON.stringify(buildProgressCard(view({ steps }))), 'utf8') < 28_000);
});

test('opening: the card is created as an entity and sent once, as a reply where the turn\'s own messages go', async () => {
  const { cards, calls, sent } = setup();
  const handle = await cards.open(target, view());

  assert.deepEqual(handle, { id: 'card_1', unlimited: true });
  assert.deepEqual(calls.map((c) => c.api), ['create']);
  assert.equal(calls[0].payload.data.type, 'card_json');
  assert.deepEqual(JSON.parse(calls[0].payload.data.data), buildProgressCard(view()));
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].chat_id, sent[0].reply_to, sent[0].thread_id, sent[0].routing], ['oc_1', 'om_user', 'omt_topic', 'standalone']);
  assert.deepEqual(sent[0].rawMessage, { msgType: 'interactive', content: JSON.stringify({ type: 'card', data: { card_id: 'card_1' } }) });
});

test('updating: the two texts are replaced in one call, with a sequence that only ever goes up', async () => {
  const { cards, calls } = setup();
  const handle = await cards.open(target, view());
  await cards.update(handle!.id, view({ status: 'Working · b:model-x · 3steps · ⏱️43s' }));
  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));

  const updates = calls.filter((c) => c.api === 'batchUpdate');
  assert.deepEqual(updates.map((c) => [c.payload.path.card_id, c.payload.data.sequence]), [['card_1', 1], ['card_1', 2]]);
  const actions = JSON.parse(updates[1].payload.data.actions);
  assert.deepEqual(actions.slice(0, 2).map((a: any) => [a.action, a.params.element_id]), [['update_element', 'status'], ['update_element', 'steps']]);
  assert.equal(actions[0].params.element.text.content, 'Completed · 3steps · ⏱️50s');
  assert.equal(actions[0].params.element.element_id, 'status');
  assert.equal(calls.some((c) => c.api === 'update'), false);
});

test('two cards keep separate sequences', async () => {
  const { cards, calls } = setup();
  const a = await cards.open(target, view());
  const b = await cards.open(target, view());
  await cards.update(a!.id, view());
  await cards.update(b!.id, view());
  await cards.update(a!.id, view());
  assert.deepEqual(calls.filter((c) => c.api === 'batchUpdate').map((c) => [c.payload.path.card_id, c.payload.data.sequence]), [['card_1', 1], ['card_2', 1], ['card_1', 2]]);
});

test('when replacing the texts fails, the whole card is replaced instead, and for that card from then on', async () => {
  const { cards, calls } = setup({ script: { batch: [new Error('400')] } });
  const handle = await cards.open(target, view());
  await cards.update(handle!.id, view({ status: 'Working · b:model-x · 3steps · ⏱️43s' }));
  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));

  assert.deepEqual(calls.map((c) => c.api), ['create', 'batchUpdate', 'update', 'update']);
  const full = calls.filter((c) => c.api === 'update');
  assert.deepEqual(full.map((c) => c.payload.data.sequence), [2, 3], 'the refused call used up its number');
  assert.equal(full[0].payload.data.card.type, 'card_json');
  assert.equal(JSON.parse(full[1].payload.data.card.data).body.elements[0].text.content, 'Completed · 3steps · ⏱️50s');
});

test('an update that fails either way is reported to the caller', async () => {
  const { cards } = setup({ script: { batch: [new Error('400')], full: [new Error('500')] } });
  const handle = await cards.open(target, view());
  await assert.rejects(cards.update(handle!.id, view()));
  await assert.rejects(cards.update('card_unknown', view()), /unknown/);
});

test('an app that may not create card entities gets an ordinary card message instead, kept current by patching the message', async () => {
  const { cards, calls, sent, logs, advance } = setup({ script: { create: [denied, denied] } });

  const handle = await cards.open(target, view());
  assert.deepEqual(handle, { id: 'msg:om_card_1', unlimited: true });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].rawMessage?.msgType, 'interactive');
  assert.deepEqual(JSON.parse(sent[0].rawMessage!.content), buildProgressCard(view()), 'the card itself, not a reference to an entity');
  assert.deepEqual([sent[0].chat_id, sent[0].reply_to, sent[0].routing], ['oc_1', 'om_user', 'standalone']);

  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));
  const patches = calls.filter((c) => c.api === 'patch');
  assert.deepEqual(patches.map((c) => c.payload.messageId), ['om_card_1']);
  assert.equal(patches[0].payload.card.body.elements[0].text.content, 'Completed · 3steps · ⏱️50s');
  assert.equal(patches[0].payload.card.config.summary.content, 'Completed · 3steps · ⏱️50s');
  assert.equal(calls.some((c) => c.api === 'batchUpdate' || c.api === 'update'), false);

  assert.equal(logs.length, 1, 'said once');
  assert.match(logs[0], /cardkit:card:write/);
  assert.match(logs[0], /99991672/);
  assert.doesNotMatch(logs[0], /app_secret=abc/);

  // The entity API is left alone for a while, then tried again: the permission may have been granted.
  await cards.open(target, view());
  assert.equal(calls.filter((c) => c.api === 'create').length, 1);
  advance(10 * 60 * 1000 + 1);
  await cards.open(target, view());
  assert.equal(calls.filter((c) => c.api === 'create').length, 2);
});

test('a create that fails for a passing reason does not put the entity API aside, and nobody is told to grant a permission', async () => {
  for (const passing of [new Error('socket hang up'), { status: 503 }, { status: 429 }, 'hang'] as Outcome[]) {
    const { cards, calls, logs } = setup({ script: { create: [passing] } });
    const first = await cards.open(target, view());
    assert.match(first!.id, /^msg:/, 'this turn still gets a card, the other way');
    const second = await cards.open(target, view());
    assert.equal(second!.id, 'card_1', 'the next turn tries the entity again');
    assert.equal(calls.filter((c) => c.api === 'create').length, 2);
    assert.doesNotMatch(logs.join('\n'), /permission/);
  }
});

test('when neither kind of card can be put up, the caller is told to show progress some other way', async () => {
  const noPatch = setup({ script: { create: [denied] }, noPatch: true });
  assert.equal(await noPatch.cards.open(target, view()), null);
  assert.equal(noPatch.sent.length, 0);

  const refused = setup({ script: { create: [denied] }, send: () => ({ sentCount: 0, isError: true }) });
  assert.equal(await refused.cards.open(target, view()), null);

  const noId = setup({ script: { create: [denied] }, send: () => ({ sentCount: 1 }) });
  assert.equal(await noId.cards.open(target, view()), null, 'a message that cannot be found again cannot be kept current');
});

test('a card entity whose message did not go out is not counted as shown', async () => {
  for (const send of [() => ({ sentCount: 0, isError: true }), () => ({ sentCount: 0 })]) {
    const { cards } = setup({ send });
    assert.equal(await cards.open(target, view()), null);
  }
});

test('one failed update does not change how other cards are updated', async () => {
  const { cards, calls } = setup({ script: { batch: [new Error('ECONNRESET')] } });
  const first = await cards.open(target, view());
  await cards.update(first!.id, view());
  const second = await cards.open(target, view());
  await cards.update(second!.id, view());

  assert.deepEqual(calls.filter((c) => c.api !== 'create').map((c) => [c.api, c.payload.path.card_id]), [
    ['batchUpdate', 'card_1'], ['update', 'card_1'], ['batchUpdate', 'card_2'],
  ]);
});

test('the closing view is tried again when it does not get through', async () => {
  const { cards, calls } = setup({ script: { batch: [{ status: 429 }], full: [{ status: 429 }] } });
  const handle = await cards.open(target, view());
  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));

  assert.deepEqual(calls.filter((c) => c.api !== 'create').map((c) => c.api), ['batchUpdate', 'update', 'update']);
  assert.deepEqual(calls.filter((c) => c.api !== 'create').map((c) => c.payload.data.sequence), [1, 2, 3]);
});

test('a view from while the turn was running never lands on top of the closing view', async () => {
  const { cards, calls } = setup({ script: { batch: ['hang'] } });
  const handle = await cards.open(target, view());
  const running = cards.update(handle!.id, view({ status: 'Working · b:model-x · 3steps · ⏱️43s' }));
  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));
  // The hanging call is given up only now. What it would fall back to is the old view.
  await running.catch(() => undefined);
  await cards.update(handle!.id, view({ status: 'Working · b:model-x · 3steps · ⏱️44s' }));

  const last = calls.at(-1)!;
  assert.match(JSON.stringify(last.payload), /Completed · 3steps/);
  assert.equal(calls.filter((c) => /Working · b:model-x · 3steps · ⏱️4[34]s/.test(JSON.stringify(c.payload)) && c.api === 'update').length, 0, 'no whole-card write of a running view after the close');
});

test('a call to the card API that never comes back is given up', async () => {
  const { cards } = setup({ script: { create: ['hang'] }, noPatch: true });
  const started = Date.now();
  assert.equal(await cards.open(target, view()), null);
  assert.ok(Date.now() - started < 2000);
});

test('the preview in the chat list follows the card to its end', async () => {
  const { cards, calls } = setup();
  const handle = await cards.open(target, view());
  await cards.update(handle!.id, view({ status: 'Working · b:model-x · 3steps · ⏱️43s' }));
  await cards.update(handle!.id, view({ status: 'Completed · 3steps · ⏱️50s', ended: true }));

  const [running, closing] = calls.filter((c) => c.api === 'batchUpdate').map((c) => JSON.parse(c.payload.data.actions));
  assert.equal(running.some((a: any) => a.action === 'partial_update_setting'), false);
  assert.deepEqual(closing.find((a: any) => a.action === 'partial_update_setting'), {
    action: 'partial_update_setting', params: { settings: { config: { summary: { content: 'Completed · 3steps · ⏱️50s' } } } },
  });
});
