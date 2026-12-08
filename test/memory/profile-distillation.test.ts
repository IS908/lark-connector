import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemoryService } from '../../src/app/memory-service.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { ConversationBuffer } from '../../src/infra/memory/buffer.js';
import { MemoryStore } from '../../src/infra/memory/file.js';
import { makeKit, okRun, tick, type SpawnFn } from '../helpers/runner-kit.js';

const ON = { LARK_PROFILE_DISTILLATION_ENABLED: 'true' };
async function setup(spawn: SpawnFn, env: Record<string, string> = ON) {
  const kit = await makeKit({ spawn, env });
  const store = new MemoryStore(kit.config.memoriesDir);
  const buffer = new ConversationBuffer();
  const logs: string[] = [];
  const memory = new MemoryService({ config: kit.config, store, buffer, runner: kit.runner, registry: kit.registry, sessions: kit.sessions, log: (l) => logs.push(l) });
  memory.start();
  return { kit, store, buffer, memory, logs };
}
async function seedEpisodes(store: MemoryStore, n: number, chatId = 'oc_1'): Promise<void> {
  for (let i = 0; i < n; i++) {
    await store.saveEpisode('chat', `Episode ${i}: the user asked for short weekly reports.`, { chatId });
    await tick(3); // distinct file names
  }
}
const PROFILE_JSON = '{"public":["prefers short weekly reports"],"private":["is worried about the Q3 deadline"]}';

test('disabled by default: no agent run', async () => {
  const { kit, store, memory } = await setup(async () => okRun('s', PROFILE_JSON), {});
  await seedEpisodes(store, 4);
  assert.equal((await memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'disabled');
  assert.equal(kit.calls.length, 0);
});

test('with enough summaries it runs read-only without a session and stores both tiers', async () => {
  const { kit, store, memory } = await setup(async () => okRun('s', PROFILE_JSON));
  await seedEpisodes(store, 3);
  const result = await memory.maybeDistillProfile('ou_alice', 'oc_1');
  assert.equal(result.status, 'done');
  const [request] = kit.adapters.a.requests;
  assert.deepEqual([request.sandbox, request.resumeSessionId], ['read-only', null]);
  assert.match(request.prompt, /short weekly reports/);
  assert.deepEqual((await store.listProfileLines('ou_alice', 'public')).map((l) => l.text), ['prefers short weekly reports']);
  assert.deepEqual((await store.listProfileLines('ou_alice', 'private')).map((l) => l.text), ['is worried about the Q3 deadline']);
});

test('too few summaries, a second call inside the cooldown, and non-user ids are skipped', async () => {
  const { kit, store, memory } = await setup(async () => okRun('s', PROFILE_JSON));
  await seedEpisodes(store, 2);
  assert.equal((await memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'skipped');
  assert.equal(kit.calls.length, 0);
  await seedEpisodes(store, 1);
  assert.equal((await memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'done');
  assert.equal((await memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'skipped');
  assert.equal(kit.calls.length, 1);
  for (const id of ['bot', 'system', '']) assert.equal((await memory.maybeDistillProfile(id, 'oc_1')).status, 'skipped');
});

test('output that is not the expected JSON changes nothing', async () => {
  const { store, memory, logs } = await setup(async () => okRun('s', 'Sure! Here is what I learned about the user: they like reports.'));
  await store.saveProfile('ou_alice', '- existing line', 'private');
  await seedEpisodes(store, 3);
  const result = await memory.maybeDistillProfile('ou_alice', 'oc_1');
  assert.equal(result.status, 'error');
  assert.deepEqual((await store.listProfileLines('ou_alice', 'private')).map((l) => l.text), ['existing line']);
  assert.deepEqual(await store.listProfileLines('ou_alice', 'public'), []);
  assert.ok(logs.some((l) => /distillation/.test(l)));
  assert.ok(!logs.some((l) => /they like reports/.test(l)), 'model output is not written to the log');
});

test('a failed agent run is reported and does not throw', async () => {
  const kit = await setup(async () => ({ events: [{ kind: 'result', ok: false, error: 'down' }], exitCode: 1, timedOut: false, aborted: false, spawnError: null, stdoutTail: '', stderrTail: 'down' }));
  await seedEpisodes(kit.store, 3);
  assert.equal((await kit.memory.maybeDistillProfile('ou_alice', 'oc_1')).status, 'error');
});

test('a successful flush triggers distillation for the people who spoke, without holding up the flush', async () => {
  let n = 0;
  const { store, memory } = await setup(async () => (++n === 1 ? okRun('s', 'Fourth summary.') : okRun('s', PROFILE_JSON)));
  await seedEpisodes(store, 3);
  const user: LarkMessage = { messageId: 'om_pd', chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_alice', text: 'weekly report please', currentUserText: 'weekly report please', messageType: 'text', rawContent: '', timestampMs: Date.now() };
  memory.recordUserMessage(user);
  memory.recordBotReply('oc_1', undefined, 'Here it is.');
  assert.equal((await memory.flush('oc_1', { reason: 'manual' })).status, 'flushed');
  for (let i = 0; i < 100 && (await store.listProfileLines('ou_alice', 'public')).length === 0; i++) await tick(5);
  assert.deepEqual((await store.listProfileLines('ou_alice', 'public')).map((l) => l.text), ['prefers short weekly reports']);
  assert.deepEqual(await store.listProfileLines('bot', 'public').catch(() => []), []);
});

test('a chat whose kind is not known, as after a restart, is treated as a private one: what was said there is not made public by default', async () => {
  const kind = async (record?: Partial<LarkMessage>): Promise<string> => {
    const { kit, store, memory } = await setup(async () => okRun('s', PROFILE_JSON));
    await seedEpisodes(store, 3);
    if (record) {
      memory.recordUserMessage({ messageId: 'om_1', chatId: 'oc_1', senderId: 'ou_alice', text: 'hi', currentUserText: 'hi', messageType: 'text', rawContent: '', chatType: 'p2p', ...record });
    }
    await memory.maybeDistillProfile('ou_alice', 'oc_1');
    return kit.adapters.a.requests[0].prompt.match(/Source chat type: (\w+)/)?.[1] ?? '(none)';
  };

  assert.equal(await kind(), 'p2p', 'never seen in this process');
  assert.equal(await kind({ chatType: 'p2p' }), 'p2p');
  assert.equal(await kind({ chatType: 'group' }), 'group');
  assert.equal(await kind({ chatType: 'doc_comment' }), 'group', 'a comment is read by everyone who can open the document');
});
