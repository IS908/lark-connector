import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ActionContext } from '../../src/infra/actions/action-channel.js';
import { saveMemoryHandler } from '../../src/infra/actions/save-memory.js';
import { MemoryStore } from '../../src/infra/memory/file.js';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'save-memory-'));
  const store = new MemoryStore(dir);
  return { dir, store, handler: saveMemoryHandler({ store }) };
}
const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({ chatId: 'oc_1', replyTo: 'om_in', senderId: 'ou_alice', cwd: '/work', currentImagePaths: [], ...over });
const episodes = (dir: string, ...parts: string[]): string[] => {
  const d = path.join(dir, 'episodes', ...parts);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => f.endsWith('.md')).map((f) => fs.readFileSync(path.join(d, f), 'utf8')) : [];
};

test('handler identity and usage', () => {
  const { handler } = setup();
  assert.equal(handler.type, 'save_memory');
  assert.match(handler.usage, /"type":"save_memory"/);
  assert.match(handler.usage, /memory_type/);
});

test('profile: written to the sender of the turn, private and appended by default', async () => {
  const { store, handler } = setup();
  const r = await handler.handle({ type: 'save_memory', memory_type: 'profile', content: 'prefers short answers', reason: 'user asked to remember' }, ctx());
  assert.equal(r.ok, true);
  assert.deepEqual((await store.listProfileLines('ou_alice', 'private')).map((l) => l.text), ['prefers short answers']);
  assert.deepEqual(await store.listProfileLines('ou_alice', 'public'), []);
  await handler.handle({ type: 'save_memory', memory_type: 'profile', content: 'works in Lisbon', reason: 'r', tier: 'public' }, ctx());
  assert.deepEqual((await store.listProfileLines('ou_alice', 'public')).map((l) => l.text), ['works in Lisbon']);
  await handler.handle({ type: 'save_memory', memory_type: 'profile', content: 'likes tea', reason: 'r', mode: 'replace' }, ctx());
  assert.deepEqual((await store.listProfileLines('ou_alice', 'private')).map((l) => l.text), ['likes tea']);
});

test('chat and thread: stored as episodes of the turn\'s conversation; a quote-reply is not a thread', async () => {
  const { dir, handler } = setup();
  assert.equal((await handler.handle({ type: 'save_memory', memory_type: 'chat', content: 'Decision: ship on Friday.', reason: 'r' }, ctx())).ok, true);
  assert.deepEqual(episodes(dir, 'oc_1').map((e) => e.trim()), ['Decision: ship on Friday.']);
  assert.equal((await handler.handle({ type: 'save_memory', memory_type: 'thread', content: 'Topic note.', reason: 'r' }, ctx({ threadId: 'omt_topic' }))).ok, true);
  assert.deepEqual(episodes(dir, 'oc_1', 'threads', 'omt_topic').map((e) => e.trim()), ['Topic note.']);
  for (const threadId of [undefined, 'om_quoted_root']) {
    const r = await handler.handle({ type: 'save_memory', memory_type: 'thread', content: 'x', reason: 'r' }, ctx(threadId ? { threadId } : {}));
    assert.equal(r.ok, false);
    assert.match(r.message, /topic/i);
  }
});

test('credential-looking content is refused and nothing is written', async () => {
  const { dir, store, handler } = setup();
  for (const memory_type of ['profile', 'chat'] as const) {
    const r = await handler.handle({ type: 'save_memory', memory_type, content: 'password: hunter2hunter2', reason: 'r' }, ctx());
    assert.equal(r.ok, false);
    assert.match(r.message, /credential/i);
    assert.doesNotMatch(r.message, /hunter2/);
  }
  assert.deepEqual(await store.listProfileLines('ou_alice', 'private'), []);
  assert.deepEqual(episodes(dir, 'oc_1'), []);
});

test('malformed actions are refused', async () => {
  const { handler } = setup();
  for (const action of [
    { type: 'save_memory' },
    { type: 'save_memory', memory_type: 'everything', content: 'x', reason: 'r' },
    { type: 'save_memory', memory_type: 'chat', content: '', reason: 'r' },
    { type: 'save_memory', memory_type: 'chat', content: 'x' },
    { type: 'save_memory', memory_type: 'profile', content: 'x', reason: 'r', tier: 'secret' },
    { type: 'save_memory', memory_type: 'profile', content: 'x', reason: 'r', target_user: 'ou_bob' },
  ]) {
    assert.equal((await handler.handle(action, ctx())).ok, false, JSON.stringify(action));
  }
});

test('a sender id that cannot be a path segment is refused, not written elsewhere', async () => {
  const { dir, handler } = setup();
  const r = await handler.handle({ type: 'save_memory', memory_type: 'profile', content: 'x', reason: 'r' }, ctx({ senderId: '../../escape' }));
  assert.equal(r.ok, false);
  assert.equal(fs.existsSync(path.join(dir, '..', 'escape')), false);
});
