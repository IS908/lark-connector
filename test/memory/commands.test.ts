import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { CommandHandler, type CommandContext } from '../../src/app/command-handler.js';
import { MemoryService } from '../../src/app/memory-service.js';
import { parseCommand } from '../../src/domain/commands.js';
import type { LarkMessage } from '../../src/infra/lark/lark-message.js';
import { ConversationBuffer } from '../../src/infra/memory/buffer.js';
import { MemoryStore } from '../../src/infra/memory/file.js';
import { loadL2Rules } from '../../src/infra/memory/privacy-rules.js';
import type { FakeAdapterOptions } from '../helpers/fake-adapter.js';
import { deferred, failedRun, makeKit, okRun, tick, turn, type SpawnFn } from '../helpers/runner-kit.js';

let seq = 0;
const msg = (over: Partial<LarkMessage> = {}): LarkMessage => ({
  messageId: `om_c${++seq}`, chatId: 'oc_1', chatType: 'p2p', senderId: 'ou_alice', text: 'hello', currentUserText: over.text ?? 'hello',
  messageType: 'text', rawContent: '', timestampMs: Date.now(), ...over,
});

async function setup(spawn: SpawnFn, opts: { env?: Record<string, string>; agents?: Record<string, FakeAdapterOptions> } = {}) {
  const kit = await makeKit({ spawn, agents: opts.agents ?? { a: {}, b: {} }, env: opts.env });
  const store = new MemoryStore(kit.config.memoriesDir);
  const buffer = new ConversationBuffer();
  const memory = new MemoryService({ config: kit.config, store, buffer, runner: kit.runner, registry: kit.registry, sessions: kit.sessions });
  memory.start();
  const access = { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: access.snapshot() }) };
  const handler = new CommandHandler({
    runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config,
    ...(memory.enabled ? { memory } : {}),
  });
  const notes: string[] = [];
  const run = (text: string, ctx: Partial<CommandContext> = {}) => handler.handle(parseCommand(text)!, {
    chatId: 'oc_1', senderId: 'ou_alice', chatType: 'p2p', messageId: `om_cmd${++seq}`, timestampMs: Date.now(),
    notify: async (t) => { notes.push(t); }, ...ctx,
  });
  return { kit, store, buffer, memory, run, notes };
}
const episodes = (kit: { config: { memoriesDir: string } }, chatId = 'oc_1'): string[] => {
  const dir = path.join(kit.config.memoriesDir, 'episodes', chatId);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')) : [];
};

test('/flush replies with count and summary; a failed flush says the content is kept; an empty buffer says so', async () => {
  let n = 0;
  const { memory, buffer, run } = await setup(async () => (++n === 1 ? failedRun('boom', 'kaboom') : okRun('s', 'They chose plan B.')));
  assert.match((await run('/flush')).reply, /没有需要归档/);
  memory.recordUserMessage(msg({ text: 'plan A or B?' }));
  const failed = (await run('/flush')).reply;
  assert.match(failed, /归档失败/);
  assert.match(failed, /保留/);
  assert.equal(buffer.getMessages('oc_1').length, 1);
  const ok = (await run('/flush')).reply;
  assert.match(ok, /1 条/);
  assert.match(ok, /They chose plan B\./);
});

test('/new archives, hands the summary to the next turn once, and moves the conversation boundary', async () => {
  const { kit, memory, run, notes } = await setup(async () => okRun('sid-1', 'Summary: they chose plan B.'));
  await kit.runner.runChatTurn(turn());
  memory.recordUserMessage(msg({ text: 'plan A or B?' }));
  const { reply } = await run('/new', { messageId: 'om_new_cmd', timestampMs: 1700000000000 });
  assert.match(reply, /新会话/);
  assert.match(reply, /摘要/);
  assert.equal(notes.length, 1, 'the user is told that archiving has started');
  const rec = await kit.sessions.get('chat:oc_1');
  assert.equal(rec?.sessionId, null);
  assert.deepEqual(rec?.boundary, { generation: 1, cutoffMessageId: 'om_new_cmd', cutoffTimestampMs: 1700000000000 });
  assert.match(rec?.pendingHandoff?.summary ?? '', /plan B/);
  assert.equal(episodes(kit).length, 1);

  const seen: Array<{ from: string; summary: string } | undefined> = [];
  const input = turn('oc_1', { buildPrompt: (ctx) => { seen.push(ctx.handoff); return 'p'; } });
  await kit.runner.runChatTurn(input);
  await kit.runner.runChatTurn(input);
  assert.match(seen[0]?.summary ?? '', /plan B/);
  assert.equal(seen[1], undefined);

  await run('/new');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.boundary?.generation, 2);
});

test('/new with an empty buffer or a failed flush still starts a new session and says no summary was carried', async () => {
  const { kit, memory, buffer, run, notes } = await setup(async () => failedRun('boom', 'kaboom'));
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, sessionId: 'sid-old', sessionAgent: 'a' }));
  const empty = (await run('/new')).reply;
  assert.match(empty, /新会话/);
  assert.equal(notes.length, 0, 'nothing to archive, so no interim note');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionId, null);

  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, sessionId: 'sid-old2', sessionAgent: 'a' }));
  memory.recordUserMessage(msg({ text: 'something' }));
  const failed = (await run('/new')).reply;
  assert.match(failed, /新会话/);
  assert.match(failed, /没有带上/);
  const rec = await kit.sessions.get('chat:oc_1');
  assert.deepEqual([rec?.sessionId, rec?.pendingHandoff], [null, undefined]);
  assert.equal(buffer.getMessages('oc_1').length, 1, 'the unarchived turns stay buffered');
});

test('/agent handoff stores the handoff summary as the episode without a second agent run', async () => {
  let n = 0;
  const { kit, memory, buffer, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'reply') : okRun('sid-a', 'Handoff: user is drafting a launch plan.')));
  await kit.runner.runChatTurn(turn());
  memory.recordUserMessage(msg({ text: 'help me draft a launch plan' }));
  await run('/handoff b');
  assert.equal(kit.calls.length, 2, 'one chat turn and one handoff summary run — no extra summarising run');
  assert.deepEqual(episodes(kit).map((e) => e.trim()), ['Handoff: user is drafting a launch plan.']);
  assert.equal(buffer.getMessages('oc_1').length, 0);
});

test('/agent --fresh archives in the background and does not delay the reply', async () => {
  const gate = deferred();
  let n = 0;
  const { kit, memory, run } = await setup(async () => { if (++n === 1) return okRun('sid-a', 'reply'); await gate.promise; return okRun('s', 'Background summary.'); });
  await kit.runner.runChatTurn(turn());
  memory.recordUserMessage(msg({ text: 'some context' }));
  const { reply } = await run('/switch b');
  assert.match(reply, /不继承/);
  assert.equal(episodes(kit).length, 0, 'the reply did not wait for the archive');
  gate.resolve();
  for (let i = 0; i < 100 && episodes(kit).length === 0; i++) await tick(5);
  assert.equal(episodes(kit).length, 1);
});

test('only a summary that is handed to the next agent stays on the default model; plain archiving at a switch does not', async () => {
  const env = { LARK_AGENT_A_MODEL: 'big', LARK_AGENT_A_SUMMARY_MODEL: 'small' };
  const summary: SpawnFn = async () => okRun('s', 'They agreed to ship on Friday.');

  const fresh = await setup(summary, { env });
  fresh.memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
  await fresh.run('/switch b');
  await tick(30);
  assert.deepEqual(fresh.kit.adapters.a.requests.map((r) => r.model), ['small'], 'nothing is handed over: an ordinary memory summary');

  const group = await setup(summary, { env });
  group.memory.recordUserMessage(msg({ text: 'can we ship on Friday?', chatType: 'group' }));
  await group.run('/handoff b', { chatType: 'group' });
  assert.deepEqual(group.kit.adapters.a.requests.map((r) => r.model), ['big'], 'this summary is what the next agent starts from');

  const renewed = await setup(summary, { env });
  renewed.memory.recordUserMessage(msg({ text: 'can we ship on Friday?' }));
  await renewed.run('/new');
  assert.deepEqual(renewed.kit.adapters.a.requests.map((r) => r.model), ['small'], '/new archives: an ordinary memory summary');
});

test('/memory in p2p shows both tiers with ids; in a group shows public only; never another user\'s lines', async () => {
  const { store, run } = await setup(async () => okRun('s', 'x'));
  await store.saveProfile('ou_alice', '- prefers short answers', 'public');
  await store.saveProfile('ou_alice', '- is preparing a surprise party', 'private');
  await store.saveProfile('ou_bob', '- bob secret hobby', 'private');
  await store.saveProfile('ou_bob', '- bob likes tea', 'public');
  const p2p = (await run('/memory')).reply;
  assert.match(p2p, /\[[0-9a-f]{8}\] prefers short answers/);
  assert.match(p2p, /\[[0-9a-f]{8}\] is preparing a surprise party/);
  assert.doesNotMatch(p2p, /bob/);
  const group = (await run('/memory', { chatType: 'group', chatId: 'oc_g' })).reply;
  assert.match(group, /prefers short answers/);
  assert.doesNotMatch(group, /surprise party/);
  assert.match(group, /单聊/);
  assert.match((await run('/memory', { senderId: 'ou_nobody' })).reply, /还没有/);
});

test('/forget removes exactly one line; --rule adds it to the private rules; an unknown id is reported', async () => {
  const { kit, store, run } = await setup(async () => okRun('s', 'x'));
  await store.saveProfile('ou_alice', '- prefers short answers\n- works on the billing team', 'public');
  const lines = await store.listProfileLines('ou_alice', 'public');
  const target = lines.find((l) => l.text.includes('billing'))!;
  assert.match((await run('/forget deadbeef')).reply, /没有找到/);
  const { reply } = await run(`/forget ${target.hash} --rule`);
  assert.match(reply, /已删除/);
  assert.match(reply, /隐私规则/);
  assert.deepEqual((await store.listProfileLines('ou_alice', 'public')).map((l) => l.text), ['prefers short answers']);
  assert.match(await loadL2Rules(kit.config.privacyRulesPath), /works on the billing team/);
  assert.match((await run(`/forget ${target.hash}`, { senderId: 'ou_bob' })).reply, /没有找到/, 'one user cannot delete another user\'s line');
});

test('memory disabled: /flush, /memory, /forget say so; /new still works', async () => {
  const { kit, run } = await setup(async () => okRun('s', 'x'), { env: { LARK_MEMORY_ENABLED: 'false' } });
  for (const text of ['/flush', '/memory', '/forget ab12cd34']) assert.match((await run(text)).reply, /记忆功能未开启/);
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, sessionId: 'sid', sessionAgent: 'a' }));
  assert.match((await run('/new')).reply, /新会话/);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionId, null);
});

test('/help lists the memory commands', async () => {
  const { run } = await setup(async () => okRun('s', 'x'));
  const help = (await run('/help')).reply;
  for (const c of ['/flush', '/memory', '/forget']) assert.ok(help.includes(c), c);
});

test('a switch without a handoff moves the conversation boundary, so the earlier turns do not follow the new agent; a handoff does not', async () => {
  const { kit, memory, run } = await setup(async () => okRun('sid-a', 'reply'));
  await kit.runner.runChatTurn(turn());
  memory.recordUserMessage(msg({ text: 'PINEAPPLE-77 is the release name' }));
  const at = Date.now();
  const { continueWith } = await run('/switch b what is the release name?', { timestampMs: at, messageId: 'om_switch' });
  assert.equal(continueWith, 'what is the release name?');
  const cut = (await kit.sessions.get('chat:oc_1'))?.boundary;
  assert.deepEqual([cut?.generation, cut?.cutoffTimestampMs, cut?.cutoffMessageId], [1, at - 1, undefined],
    'just before the carried message, which is the first of the new stretch and is not cut off itself');

  await run('/switch a', { timestampMs: at + 10, messageId: 'om_switch_2' });
  const second = (await kit.sessions.get('chat:oc_1'))?.boundary;
  assert.deepEqual([second?.generation, second?.cutoffMessageId, second?.cutoffTimestampMs], [2, 'om_switch_2', at + 10], 'without a message: at the command itself, like /new');

  await run('/handoff b');
  assert.equal((await kit.sessions.get('chat:oc_1'))?.boundary?.generation, 2, 'a handoff carries the conversation on');
});
