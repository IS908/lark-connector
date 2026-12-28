import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryService } from '../../src/app/memory-service.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { BufferJournal } from '../../src/infra/memory/buffer-journal.js';
import { ConversationBuffer } from '../../src/infra/memory/buffer.js';
import { MemoryStore } from '../../src/infra/memory/file.js';
import type { FakeAdapterOptions } from '../helpers/fake-adapter.js';
import { failedRun, makeKit, okRun, processResult, tick, type SpawnFn } from '../helpers/runner-kit.js';

let seq = 0;
const msg = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: `om_m${++seq}`, chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_alice', text: 'hello', currentUserText: over.text ?? 'hello',
  messageType: 'text', rawContent: '', timestampMs: Date.now(), ...over,
});

async function setup(spawn: SpawnFn, opts: { env?: Record<string, string>; agents?: Record<string, FakeAdapterOptions> } = {}) {
  const kit = await makeKit({ spawn, agents: opts.agents ?? { a: {}, b: {} }, env: opts.env });
  const store = new MemoryStore(kit.config.memoriesDir);
  const buffer = new ConversationBuffer();
  const logs: string[] = [];
  const memory = new MemoryService({ config: kit.config, store, buffer, runner: kit.runner, registry: kit.registry, sessions: kit.sessions, log: (l) => logs.push(l) });
  memory.start();
  return { kit, store, buffer, memory, logs };
}
const episodeFiles = (dir: string): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')) : []);

test('flush runs the memory agent read-only, without a session, and stores its text as an episode', async () => {
  const { kit, memory, buffer } = await setup(async () => okRun('sid-ignored', 'They agreed to ship on Friday.'), { env: { LARK_MEMORY_AGENT: 'b' } });
  memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
  memory.recordBotReply('oc_1', undefined, 'Yes, Friday works.');
  const out = await memory.flush('oc_1', { reason: 'manual' });
  assert.deepEqual([out.status, out.messageCount, out.summary], ['flushed', 2, 'They agreed to ship on Friday.']);
  const [request] = kit.adapters.b.requests;
  assert.deepEqual([request.sandbox, request.resumeSessionId, request.cwd], ['read-only', null, path.join(kit.config.agentCwd, '_memory')]);
  assert.match(request.prompt, /can we ship on Friday\?/);
  assert.match(request.prompt, /<untrusted-data/);
  assert.doesNotMatch(request.prompt, /save_memory/);
  const dir = path.join(kit.config.memoriesDir, 'episodes', 'oc_1');
  assert.equal(episodeFiles(dir).length, 1);
  assert.match(fs.readFileSync(path.join(dir, episodeFiles(dir)[0]), 'utf8'), /ship on Friday/);
  assert.equal(buffer.getMessages('oc_1').length, 0);
  assert.equal(await kit.sessions.get('chat:oc_1'), null, 'a flush never creates or touches a chat session');
});

test('thread flush stores a thread-scoped episode and leaves the rest of the chat buffered', async () => {
  const { kit, memory, buffer } = await setup(async () => okRun('s', 'Thread summary.'));
  memory.recordUserMessage(msg({ text: 'in the topic', threadId: 'omt_topic' }));
  memory.recordUserMessage(msg({ text: 'in the main chat' }));
  memory.recordUserMessage(msg({ text: 'a quote-reply', threadId: 'om_quoted' }));
  const out = await memory.flush('oc_1', { threadId: 'omt_topic', reason: 'manual' });
  assert.equal(out.messageCount, 1);
  assert.equal(episodeFiles(path.join(kit.config.memoriesDir, 'episodes', 'oc_1', 'threads', 'omt_topic')).length, 1);
  assert.equal(buffer.getMessages('oc_1').length, 2, 'the quote-reply belongs to the chat scope, not to a thread');
});

test('unavailable agent, timeout, non-zero exit or blank output → failed; the buffer is untouched; nothing is written', async () => {
  const cases: Array<[SpawnFn, FakeAdapterOptions]> = [
    [async () => okRun('s', 'x'), { probe: { available: false, detail: 'gone' } }],
    [async () => processResult({ timedOut: true, exitCode: null }), {}],
    [async () => failedRun('boom'), {}],
    [async () => okRun('s', '   \n'), {}],
  ];
  for (const [spawn, agent] of cases) {
    const { kit, memory, buffer } = await setup(spawn, { agents: { a: agent } });
    memory.recordUserMessage(msg({ text: 'keep me' }));
    const out = await memory.flush('oc_1', { reason: 'manual' });
    assert.equal(out.status, 'failed');
    assert.ok(out.reason && out.reason.length > 0);
    assert.equal(buffer.getMessages('oc_1').length, 1);
    assert.equal(fs.existsSync(path.join(kit.config.memoriesDir, 'episodes', 'oc_1')), false);
  }
});

test('an empty buffer is reported as empty without running an agent', async () => {
  const { kit, memory } = await setup(async () => okRun('s', 'x'));
  assert.equal((await memory.flush('oc_1', { reason: 'manual' })).status, 'empty');
  assert.equal(kit.calls.length, 0);
});

test('summaryOverride stores the given text without running an agent', async () => {
  const { kit, memory } = await setup(async () => okRun('s', 'should not be used'));
  memory.recordUserMessage(msg());
  const out = await memory.flush('oc_1', { reason: 'agent_switch', summaryOverride: 'Handoff: user wants a weekly report.' });
  assert.deepEqual([out.status, out.summary], ['flushed', 'Handoff: user wants a weekly report.']);
  assert.equal(kit.calls.length, 0);
  const dir = path.join(kit.config.memoriesDir, 'episodes', 'oc_1');
  assert.match(fs.readFileSync(path.join(dir, episodeFiles(dir)[0]), 'utf8'), /weekly report/);
});

test('a summary that is nothing but credential material is not stored, and the turn is not retried forever', async () => {
  const { kit, memory, buffer, logs } = await setup(async () => okRun('s', 'password: hunter2hunter2'));
  memory.recordUserMessage(msg({ text: 'here is the secret' }));
  const out = await memory.flush('oc_1', { reason: 'manual' });
  assert.equal(out.status, 'flushed');
  assert.equal(out.summary, undefined);
  assert.equal(buffer.getMessages('oc_1').length, 0);
  assert.equal(episodeFiles(path.join(kit.config.memoriesDir, 'episodes', 'oc_1')).length, 0);
  assert.ok(logs.some((l) => /credential/.test(l)));
  assert.ok(!logs.some((l) => /hunter2/.test(l)));
});

test('a long bot reply is recorded as its beginning and its end, 2000 characters at most', async () => {
  const { memory, buffer } = await setup(async () => okRun('s', 'x'));
  memory.recordBotReply('oc_1', undefined, `START${'x'.repeat(5000)}THE CONCLUSION`);
  memory.recordBotReply('oc_1', undefined, 'y'.repeat(2000));
  const [long, exact] = buffer.getMessages('oc_1');
  assert.ok(long!.text.length <= 2000, `length ${long!.text.length}`);
  assert.match(long!.text, /^START/);
  assert.match(long!.text, /THE CONCLUSION$/);
  assert.match(long!.text, /x\n…\nx/, 'the cut is marked');
  assert.equal(exact!.text, 'y'.repeat(2000), 'a reply that fits is kept as it is');
});

test('reactions are not recorded; memory can be turned off', async () => {
  const { memory, buffer } = await setup(async () => okRun('s', 'x'));
  memory.recordBotReply('oc_1', undefined, 'an answer');
  memory.recordUserMessage(msg({ messageType: 'reaction', text: '[Reaction Event]' }));
  const stored = buffer.getMessages('oc_1');
  assert.equal(stored.length, 1);
  assert.equal(stored[0].role, 'assistant');

  const off = await setup(async () => okRun('s', 'x'), { env: { LARK_MEMORY_ENABLED: 'false' } });
  assert.equal(off.memory.enabled, false);
  off.memory.recordUserMessage(msg());
  assert.equal(off.buffer.getMessages('oc_1').length, 0);
  assert.equal((await off.memory.flush('oc_1', { reason: 'manual' })).status, 'empty');
  const m = msg();
  assert.equal(await off.memory.enrich(m), m);
});

test('p2p: public and private profile lines are selected; the message text stays the user\'s own words', async () => {
  const { store, memory } = await setup(async () => okRun('s', 'x'));
  await store.saveProfile('ou_alice', '- prefers short answers', 'public');
  await store.saveProfile('ou_alice', '- is preparing a surprise party', 'private');
  const m = msg({ text: 'what should I do today?' });
  const enriched = await memory.enrich(m);
  assert.equal(enriched.text, 'what should I do today?');
  assert.match(enriched.memory?.full ?? '', /prefers short answers/);
  assert.match(enriched.memory?.full ?? '', /surprise party/);
  assert.equal(enriched.memory?.policy, undefined, 'no group policy in a direct chat');
});

test('group: another member never gets the sender\'s private lines; a broad "what do you know about me" gets public only; the policy is separate', async () => {
  const { store, memory } = await setup(async () => okRun('s', 'x'));
  await store.saveProfile('ou_alice', '- prefers short answers', 'public');
  await store.saveProfile('ou_alice', '- is preparing a surprise party', 'private');
  const fromBob = await memory.enrich(msg({ chatId: 'oc_g', chatType: 'group', senderId: 'ou_bob', text: 'what is Alice up to?' }));
  assert.doesNotMatch(`${fromBob.memory?.full}${fromBob.memory?.deduped}`, /surprise party/);
  const own = await memory.enrich(msg({ chatId: 'oc_g2', chatType: 'group', senderId: 'ou_alice', text: 'plan my week' }));
  assert.match(own.memory?.full ?? '', /surprise party/);
  assert.ok((own.memory?.policy ?? '').length > 0);
  assert.doesNotMatch(own.memory?.full ?? '', /Profile Context Policy/i, 'the policy is not mixed into the data');
  const broad = await memory.enrich(msg({ chatId: 'oc_g3', chatType: 'group', senderId: 'ou_alice', text: 'what do you know about me?' }));
  assert.doesNotMatch(broad.memory?.full ?? '', /surprise party/);
  assert.match(broad.memory?.full ?? '', /prefers short answers/);
});

test('requiredVisibility: null in a direct chat; names the sender and the policy in a group, also for reactions; enrich never touches the session', async () => {
  const { kit, memory } = await setup(async () => okRun('s', 'x'));
  assert.equal(memory.requiredVisibility(msg()), null);
  assert.deepEqual(memory.requiredVisibility(msg({ chatType: 'group', senderId: 'ou_bob', text: 'plan my week' })), { policy: 'group-sender-private-v2', senderId: 'ou_bob' });
  assert.deepEqual(memory.requiredVisibility(msg({ chatType: 'group', senderId: 'ou_bob', text: 'what do you know about me?' })), { policy: 'group-public-v2', senderId: 'ou_bob' });
  assert.deepEqual(memory.requiredVisibility(msg({ chatType: 'group', senderId: 'ou_bob', messageType: 'reaction', currentUserText: undefined })), { policy: 'group-public-v2', senderId: 'ou_bob' });
  await memory.enrich(msg({ chatId: 'oc_g', chatType: 'group', senderId: 'ou_bob', text: 'plan my week' }));
  assert.equal(await kit.sessions.get('chat:oc_g'), null);
});

test('both selections are returned: everything, and what is new since it was last given', async () => {
  const { store, memory } = await setup(async () => okRun('s', 'x'));
  await store.saveProfile('ou_alice', '- prefers short answers', 'public');
  const first = await memory.enrich(msg({ text: 'one' }));
  assert.match(first.memory?.full ?? '', /prefers short answers/);
  assert.match(first.memory?.deduped ?? '', /prefers short answers/);
  const second = await memory.enrich(msg({ text: 'two' }));
  assert.match(second.memory?.full ?? '', /prefers short answers/, 'the full selection is always complete');
  assert.doesNotMatch(second.memory?.deduped ?? '', /prefers short answers/);
  memory.resetInjection('oc_1');
  const third = await memory.enrich(msg({ text: 'three' }));
  assert.match(third.memory?.deduped ?? '', /prefers short answers/);
});

test('turns before the conversation boundary are left out of the recent turns', async () => {
  const { kit, memory } = await setup(async () => okRun('s', 'x'));
  const t0 = Date.now() - 60_000;
  memory.recordUserMessage(msg({ text: 'OLD-TOPIC-ALPHA', timestampMs: t0 }));
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, boundary: { generation: 1, cutoffMessageId: 'om_cut', cutoffTimestampMs: t0 + 1000 } }));
  memory.recordUserMessage(msg({ text: 'NEW-TOPIC-BETA', timestampMs: t0 + 2000 }));
  const enriched = await memory.enrich(msg({ text: 'continue', timestampMs: t0 + 3000 }));
  assert.doesNotMatch(enriched.memory?.recentTurns ?? '', /OLD-TOPIC-ALPHA/);
  assert.match(enriched.memory?.recentTurns ?? '', /NEW-TOPIC-BETA/);
});

test('a matched skill is put into the block as text; no file path is handed to the agent', async () => {
  const { kit, store, memory } = await setup(async () => okRun('s', 'x'));
  await store.saveSkill('deploy checklist', 'steps to deploy the service safely', 'STEP-ONE build\nSTEP-TWO release');
  const enriched = await memory.enrich(msg({ text: 'walk me through the deploy checklist' }));
  assert.match(enriched.memory?.full ?? '', /STEP-ONE build/);
  assert.ok(!(enriched.memory?.full ?? '').includes(kit.config.memoriesDir));
});

test('a skill that holds dollar signs is put into the block as it was written', async () => {
  const { store, memory } = await setup(async () => okRun('s', 'x'));
  const body = "run: echo $$ && grep -E '^x$' f\nthen: sed \"s/a/$&b/\" and echo $`y";
  await store.saveSkill('deploy checklist', 'steps to deploy the service safely', body);
  const full = (await memory.enrich(msg({ text: 'walk me through the deploy checklist' }))).memory?.full ?? '';
  for (const line of body.split('\n')) assert.ok(full.includes(line), `missing: ${line}\n${full}`);
});

test('a summary whose credential spans two lines is withheld, not retried forever', async () => {
  const { kit, memory, buffer } = await setup(async () => okRun('s', 'They shared the login.\npassword:\nhunter2hunter2 was mentioned.'));
  memory.recordUserMessage(msg({ text: 'here it is' }));
  const out = await memory.flush('oc_1', { reason: 'manual' });
  assert.equal(out.status, 'flushed');
  assert.equal(buffer.getMessages('oc_1').length, 0);
  const dir = path.join(kit.config.memoriesDir, 'episodes', 'oc_1');
  for (const f of episodeFiles(dir)) assert.doesNotMatch(fs.readFileSync(path.join(dir, f), 'utf8'), /hunter2/);
});

test('with a supplied summary only the main conversation is archived; topic threads keep their turns', async () => {
  const { memory, buffer } = await setup(async () => okRun('s', 'x'));
  memory.recordUserMessage(msg({ text: 'main chat turn' }));
  memory.recordUserMessage(msg({ text: 'topic turn', threadId: 'omt_topic' }));
  const out = await memory.flush('oc_1', { reason: 'agent_switch', summaryOverride: 'Handoff summary.', mainOnly: true });
  assert.deepEqual([out.status, out.messageCount], ['flushed', 1]);
  assert.deepEqual(buffer.getMessages('oc_1').map((m) => m.text), ['topic turn']);
});

test('a chat that never goes quiet is archived by size, and a buffer that cannot be archived is capped', async () => {
  let runs = 0;
  const ok = await setup(async () => { runs++; return okRun('s', 'Summary of a long stretch.'); });
  for (let i = 0; i < 200; i++) ok.memory.recordUserMessage(msg({ text: `turn ${i}` }));
  for (let i = 0; i < 100 && runs === 0; i++) await tick(5);
  assert.equal(runs, 1, 'reaching 200 waiting turns starts one archive run');
  for (let i = 0; i < 100 && ok.buffer.getMessages('oc_1').length > 0; i++) await tick(5);
  assert.equal(ok.buffer.getMessages('oc_1').length, 0);

  const failing = await setup(async () => failedRun('down'));
  for (let i = 0; i < 1100; i++) failing.memory.recordUserMessage(msg({ text: `turn ${i}` }));
  await tick(30);
  assert.ok(failing.buffer.getMessages('oc_1').length <= 1000, `buffer holds ${failing.buffer.getMessages('oc_1').length}`);
  assert.ok(failing.logs.some((l) => /dropped/.test(l)));
});

test('turns recorded before a restart are summarised by the first flush after it', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'They agreed to ship on Friday.'), agents: { a: {} } });
  const journalDir = path.join(kit.config.memoriesDir, '.buffer');
  const service = (logs: string[] = []): { memory: MemoryService; buffer: ConversationBuffer; logs: string[] } => {
    const buffer = new ConversationBuffer({ journal: new BufferJournal(journalDir) });
    const memory = new MemoryService({
      config: kit.config, store: new MemoryStore(kit.config.memoriesDir), buffer, runner: kit.runner, registry: kit.registry, sessions: kit.sessions,
      log: (l) => logs.push(l),
    });
    memory.start();
    return { memory, buffer, logs };
  };

  const before = service();
  before.memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
  before.memory.recordBotReply('oc_1', undefined, 'Yes, Friday works.');
  before.memory.stop();

  const after = service();
  assert.ok(after.logs.some((l) => /restored 2 unarchived turns in 1 chat/.test(l)), after.logs.join('\n'));
  assert.doesNotMatch(after.logs.join('\n'), /Friday/, 'the log names counts, never content');
  const out = await after.memory.flush('oc_1', { reason: 'manual' });

  assert.deepEqual([out.status, out.messageCount], ['flushed', 2]);
  assert.match(kit.adapters.a.requests[0].prompt, /can we ship on Friday\?/);
  assert.match(kit.adapters.a.requests[0].prompt, /Yes, Friday works\./);
  after.memory.stop();
});

test('a start with nothing to restore says nothing about it', async () => {
  const { logs } = await setup(async () => okRun('s', 'x'));
  assert.doesNotMatch(logs.join('\n'), /restored/);
});
