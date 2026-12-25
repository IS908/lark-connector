import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryService } from '../../src/app/memory-service.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { ConversationBuffer } from '../../src/infra/memory/buffer.js';
import { MemoryStore } from '../../src/infra/memory/file.js';
import type { FakeAdapterOptions } from '../helpers/fake-adapter.js';
import { failedRun, makeKit, okRun, processResult, tick, type SpawnFn } from '../helpers/runner-kit.js';

let seq = 0;
const msg = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: `om_s${++seq}`, chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_alice', text: 'hello', currentUserText: over.text ?? 'hello',
  messageType: 'text', rawContent: '', timestampMs: Date.now(), ...over,
});

async function setup(spawn: SpawnFn, opts: { env?: Record<string, string>; agents?: Record<string, FakeAdapterOptions> } = {}) {
  const kit = await makeKit({ spawn, agents: opts.agents ?? { a: {}, b: {} }, env: opts.env });
  const store = new MemoryStore(kit.config.memoriesDir);
  const logs: string[] = [];
  const memory = new MemoryService({ config: kit.config, store, buffer: new ConversationBuffer(), runner: kit.runner, registry: kit.registry, sessions: kit.sessions, log: (l) => logs.push(l) });
  memory.start();
  const flush = async () => {
    memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
    return memory.flush('oc_1', { reason: 'manual' });
  };
  return { kit, store, memory, logs, flush };
}
const summary: SpawnFn = async () => okRun('s', 'They agreed to ship on Friday.');
const BOTH = { LARK_AGENT_A_MODEL: 'big', LARK_AGENT_A_SUMMARY_MODEL: 'small' };

test('a summary runs on the summary model of the memory agent; a chat turn keeps the main model', async () => {
  const { kit, flush } = await setup(summary, { env: BOTH });
  assert.equal((await flush()).status, 'flushed');
  await kit.runner.runChatTurn({ chatId: 'oc_1', buildPrompt: () => 'hi', imagePaths: [], extraWritableDirs: [], extraReadableDirs: [], env: {} });
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.model), ['small', 'big']);
});

test('the summary model belongs to the agent that writes the summaries, not to the default agent', async () => {
  const { kit, flush } = await setup(summary, { env: { ...BOTH, LARK_MEMORY_AGENT: 'b', LARK_AGENT_B_SUMMARY_MODEL: 'b-small' } });
  await flush();
  assert.deepEqual(kit.adapters.b.requests.map((r) => r.model), ['b-small']);
  assert.equal(kit.adapters.a.requests.length, 0);
});

test('an agent can bring its own summary model; the configured one wins', async () => {
  const builtin = await setup(summary, { agents: { a: { defaultSummaryModel: 'lite' } }, env: { LARK_AGENT_A_MODEL: 'big' } });
  await builtin.flush();
  assert.equal(builtin.kit.adapters.a.requests[0].model, 'lite');

  const configured = await setup(summary, { agents: { a: { defaultSummaryModel: 'lite' } }, env: BOTH });
  await configured.flush();
  assert.equal(configured.kit.adapters.a.requests[0].model, 'small');
});

test('with no summary model anywhere, summaries run on the agent\'s default model as before', async () => {
  const { kit, flush } = await setup(summary, { env: { LARK_AGENT_A_MODEL: 'big' } });
  await flush();
  assert.equal(kit.adapters.a.requests[0].model, 'big');
});

test('a summary model name goes through the alias table', async () => {
  const { kit, flush } = await setup(summary, { env: { LARK_AGENT_A_SUMMARY_MODEL: 'cheap', LARK_AGENT_A_MODEL_ALIASES: '{"cheap":"vendor-small-1"}' } });
  await flush();
  assert.equal(kit.adapters.a.requests[0].model, 'vendor-small-1');
});

test('profile distillation runs on the summary model too', async () => {
  const { kit, store, memory } = await setup(async () => okRun('s', '{"public":["prefers short reports"],"private":[]}'),
    { env: { ...BOTH, LARK_PROFILE_DISTILLATION_ENABLED: 'true' } });
  for (let i = 0; i < 3; i++) {
    await store.saveEpisode('chat', `Episode ${i}: the user asked for short weekly reports.`, { chatId: 'oc_1' });
    await tick(3);
  }
  assert.equal((await memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'done');
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.model), ['small']);
});

test('when the summary model fails, the run is repeated once on the default model', async () => {
  let n = 0;
  const { kit, flush, logs } = await setup(async () => (++n === 1 ? failedRun('unknown model', 'model not found') : okRun('s', 'They agreed to ship on Friday.')), { env: BOTH });
  const out = await flush();
  assert.deepEqual([out.status, out.summary], ['flushed', 'They agreed to ship on Friday.']);
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.model), ['small', 'big']);
  assert.ok(logs.some((l) => /summary model/.test(l) && /default model/.test(l)), logs.join('\n'));
  assert.ok(logs.every((l) => !/ship on Friday/.test(l)), 'the log names the failure, not the conversation');
});

test('a run that timed out, or failed on the default model already, is not repeated', async () => {
  const timedOut = await setup(async () => processResult({ timedOut: true, exitCode: null }), { env: BOTH });
  assert.equal((await timedOut.flush()).status, 'failed');
  assert.equal(timedOut.kit.adapters.a.requests.length, 1);

  const noSummaryModel = await setup(async () => failedRun('boom', 'kaboom'), { env: { LARK_AGENT_A_MODEL: 'big' } });
  assert.equal((await noSummaryModel.flush()).status, 'failed');
  assert.equal(noSummaryModel.kit.adapters.a.requests.length, 1);

  for (const kind of ['auth', 'rate-limit'] as const) {
    const refused = await setup(async () => failedRun('refused', 'refused'), { env: BOTH, agents: { a: { classify: () => kind }, b: {} } });
    assert.equal((await refused.flush()).status, 'failed');
    assert.equal(refused.kit.adapters.a.requests.length, 1, `${kind}: another model would be refused the same way`);
  }

  const same = await setup(async () => failedRun('boom', 'kaboom'), { env: { LARK_AGENT_A_MODEL: 'big', LARK_AGENT_A_SUMMARY_MODEL: 'big' } });
  assert.equal((await same.flush()).status, 'failed');
  assert.equal(same.kit.adapters.a.requests.length, 1, 'the summary model is the default model: nothing else to try');
});

test('the summary written to hand a group chat over to another agent stays on the default model', async () => {
  const { kit, memory } = await setup(summary, { env: BOTH });
  memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
  assert.equal((await memory.flush('oc_1', { reason: 'agent_switch', forHandoff: true })).status, 'flushed');
  memory.recordUserMessage(msg({ text: 'and the week after?' }));
  assert.equal((await memory.flush('oc_1', { reason: 'agent_switch' })).status, 'flushed');
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.model), ['big', 'small'], 'the reason alone does not decide it');
});

test('a summary gets a time limit of its own, well below what a chat turn gets', async () => {
  const limits: number[] = [];
  const spawn: SpawnFn = async (opts) => { limits.push((opts as { timeoutMs: number }).timeoutMs); return okRun('s', 'They agreed to ship on Friday.'); };
  const { kit, flush } = await setup(spawn, { env: { LARK_AGENT_TIMEOUT_MS: '1200000' } });
  await flush();
  await kit.runner.runChatTurn({ chatId: 'oc_1', buildPrompt: () => 'hi', imagePaths: [], extraWritableDirs: [], extraReadableDirs: [], env: {} });
  assert.deepEqual(limits, [300_000, 1_200_000]);
});

test('LARK_MEMORY_TIMEOUT_MS sets the time limit of a summary', async () => {
  const limits: number[] = [];
  const spawn: SpawnFn = async (opts) => { limits.push((opts as { timeoutMs: number }).timeoutMs); return okRun('s', 'They agreed to ship on Friday.'); };
  const { flush } = await setup(spawn, { env: { LARK_MEMORY_TIMEOUT_MS: '90000' } });
  await flush();
  assert.deepEqual(limits, [90_000]);
});

test('a summary never gets longer than a chat turn does', async () => {
  const limits: number[] = [];
  const spawn: SpawnFn = async (opts) => { limits.push((opts as { timeoutMs: number }).timeoutMs); return okRun('s', 'They agreed to ship on Friday.'); };
  const { flush } = await setup(spawn, { env: { LARK_AGENT_TIMEOUT_MS: '60000' } });
  await flush();
  assert.deepEqual(limits, [60_000]);
});
