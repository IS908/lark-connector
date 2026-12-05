import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  buildSessionKey, emptySession, resolveAgent, resolveCwd, resumableSessionId, withNewSession, type SessionRecord,
} from '../src/domain/session.js';
import { ChatDefaultsStore } from '../src/infra/store/chat-defaults.js';
import { FileSessionStore } from '../src/infra/store/session-store.js';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'session-test-'));
const rec = (over: Partial<SessionRecord> = {}): SessionRecord => ({ ...emptySession('oc_1'), ...over });

test('session keys', () => {
  assert.equal(buildSessionKey('oc_1'), 'chat:oc_1');
  assert.equal(buildSessionKey('oc_1', 'omt_2'), 'chat:oc_1:thread:omt_2');
  assert.equal(emptySession('oc_1', 'omt_2').key, 'chat:oc_1:thread:omt_2');
});

test('agent precedence: session > chat default > global', () => {
  assert.equal(resolveAgent(rec({ agent: 's' }), { agent: 'c' }, 'g'), 's');
  assert.equal(resolveAgent(rec({ agent: null }), { agent: 'c' }, 'g'), 'c');
  assert.equal(resolveAgent(null, { agent: 'c' }, 'g'), 'c');
  assert.equal(resolveAgent(null, undefined, 'g'), 'g');
  assert.equal(resolveAgent(rec(), { model: 'm' }, 'g'), 'g');
});

test('cwd: chat default wins over the global one', () => {
  assert.equal(resolveCwd({ cwd: '/proj' }, '/work'), '/proj');
  assert.equal(resolveCwd(undefined, '/work'), '/work');
});

test('resumableSessionId is null when agent differs', () => {
  const r = rec({ sessionId: 'sid', sessionAgent: 'a', cwd: '/w' });
  assert.equal(resumableSessionId(r, 'a', '/w'), 'sid');
  assert.equal(resumableSessionId(r, 'b', '/w'), null);
});

test('resumableSessionId is null when cwd differs or nothing is stored', () => {
  assert.equal(resumableSessionId(rec({ sessionId: 'sid', sessionAgent: 'a', cwd: '/w' }), 'a', '/other'), null);
  assert.equal(resumableSessionId(rec(), 'a', '/w'), null);
});

test('withNewSession clears the session but keeps agent, models and handoff', () => {
  const r = withNewSession(rec({ agent: 'a', sessionId: 'sid', sessionAgent: 'a', cwd: '/w', rulesInjected: true, models: { a: 'm' },
    pendingHandoff: { from: 'b', summary: 's', createdAt: 1 } }));
  assert.deepEqual([r.sessionId, r.sessionAgent, r.rulesInjected], [null, null, false]);
  assert.deepEqual([r.agent, r.models, r.pendingHandoff?.from], ['a', { a: 'm' }, 'b']);
});

test('put/get roundtrip and file mode 0600', async () => {
  const dir = tmp();
  const store = new FileSessionStore(dir);
  const r = rec({ agent: 'a', sessionId: 'sid', sessionAgent: 'a', cwd: '/w', models: { a: 'm' } });
  await store.put(r);
  const back = await store.get('chat:oc_1');
  assert.deepEqual({ ...back, updatedAt: 0 }, { ...r, updatedAt: 0 });
  assert.ok((back?.updatedAt ?? 0) > 0);
  const [file] = fs.readdirSync(dir);
  assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  assert.equal(file, `${Buffer.from('chat:oc_1').toString('base64url')}.json`);
});

test('missing key reads as null', async () => {
  assert.equal(await new FileSessionStore(tmp()).get('chat:none'), null);
});

test('corrupted, truncated or foreign files read as null', async () => {
  const dir = tmp();
  const store = new FileSessionStore(dir);
  const file = (key: string): string => path.join(dir, `${Buffer.from(key).toString('base64url')}.json`);
  fs.writeFileSync(file('chat:a'), '{"key":');
  fs.writeFileSync(file('chat:b'), '');
  fs.writeFileSync(file('chat:c'), '[1,2,3]');
  fs.writeFileSync(file('chat:d'), JSON.stringify({ key: 'chat:other', chatId: 'other' }));
  for (const key of ['chat:a', 'chat:b', 'chat:c', 'chat:d']) assert.equal(await store.get(key), null, key);
});

test('a record from an older shape is normalised, not rejected', async () => {
  const dir = tmp();
  const store = new FileSessionStore(dir);
  fs.writeFileSync(path.join(dir, `${Buffer.from('chat:oc_1').toString('base64url')}.json`), JSON.stringify({ key: 'chat:oc_1', chatId: 'oc_1', agent: 'a' }));
  const r = await store.get('chat:oc_1');
  assert.deepEqual([r?.agent, r?.sessionId, r?.models, r?.rulesInjected], ['a', null, {}, false]);
});

test('concurrent update on one key does not lose writes', async () => {
  const store = new FileSessionStore(tmp());
  await Promise.all(Array.from({ length: 20 }, () =>
    store.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, models: { n: String(Number(r.models.n ?? '0') + 1) } }))));
  assert.equal((await store.get('chat:oc_1'))?.models.n, '20');
});

test('update creates the record when absent and survives a throwing mutator', async () => {
  const store = new FileSessionStore(tmp());
  await assert.rejects(store.update('chat:oc_9', 'oc_9', undefined, () => { throw new Error('nope'); }), /nope/);
  const r = await store.update('chat:oc_9', 'oc_9', undefined, (x) => ({ ...x, agent: 'a' }));
  assert.equal(r.agent, 'a');
});

test('chat-defaults: missing file is empty', async () => {
  const store = new ChatDefaultsStore(path.join(tmp(), 'chat-defaults.json'));
  await store.load();
  assert.equal(store.get('oc_1'), undefined);
});

test('chat-defaults: loads entries', async () => {
  const p = path.join(tmp(), 'chat-defaults.json');
  fs.writeFileSync(p, JSON.stringify({ version: 1, chats: { oc_1: { agent: 'a', model: 'm', cwd: '/proj' }, oc_2: {} } }));
  const store = new ChatDefaultsStore(p);
  await store.load();
  assert.deepEqual(store.get('oc_1'), { agent: 'a', model: 'm', cwd: '/proj' });
  assert.deepEqual(store.get('oc_2'), {});
});

test('chat-defaults: bad JSON or bad shape throws with the path in the message', async () => {
  const p = path.join(tmp(), 'chat-defaults.json');
  fs.writeFileSync(p, '{oops');
  await assert.rejects(new ChatDefaultsStore(p).load(), new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  fs.writeFileSync(p, JSON.stringify({ version: 1, chats: { oc_1: { agent: 5 } } }));
  await assert.rejects(new ChatDefaultsStore(p).load(), /chat-defaults\.json/);
  fs.writeFileSync(p, JSON.stringify({ version: 1, chats: { oc_1: { cwd: 'relative/path' } } }));
  await assert.rejects(new ChatDefaultsStore(p).load(), /absolute/);
});

test('boundary and memory visibility survive a store roundtrip; malformed values are dropped', async () => {
  const dir = tmp();
  const store = new FileSessionStore(dir);
  await store.put(rec({ boundary: { generation: 3, cutoffMessageId: 'om_cut', cutoffTimestampMs: 1700000000000 }, memoryVisibility: { policy: 'group-sender-private', senderId: 'ou_1' } }));
  const back = await store.get('chat:oc_1');
  assert.deepEqual(back?.boundary, { generation: 3, cutoffMessageId: 'om_cut', cutoffTimestampMs: 1700000000000 });
  assert.deepEqual(back?.memoryVisibility, { policy: 'group-sender-private', senderId: 'ou_1' });

  const file = path.join(dir, `${Buffer.from('chat:oc_2').toString('base64url')}.json`);
  fs.writeFileSync(file, JSON.stringify({ key: 'chat:oc_2', chatId: 'oc_2', boundary: { generation: 'x' }, memoryVisibility: 'nope' }));
  const odd = await store.get('chat:oc_2');
  assert.equal(odd?.boundary, undefined);
  assert.equal(odd?.memoryVisibility, undefined);
});

test('withNewSession keeps the conversation boundary and drops the memory visibility binding', () => {
  const r = withNewSession(rec({ sessionId: 'sid', sessionAgent: 'a', boundary: { generation: 2 }, memoryVisibility: { policy: 'p', senderId: 'ou_1' } }));
  assert.deepEqual(r.boundary, { generation: 2 });
  assert.equal(r.memoryVisibility, undefined);
});
