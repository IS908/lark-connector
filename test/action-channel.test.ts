import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createActionChannel, readActions, sweepStaleTurns } from '../src/infra/actions/action-channel.js';

const turnsDir = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'actions-test-')), 'turns');
const TYPES = [{ type: 'send_message', usage: '{"type":"send_message","kind":"file","path":"/abs/path"}' }];
const envelope = (token: string, actions: unknown[], extra: Record<string, unknown> = {}): string =>
  `${JSON.stringify({ version: 1, token, type: 'lark_action_request', actions, ...extra })}\n`;

test('channel layout, permissions, env and instructions', async () => {
  const root = turnsDir();
  const ch = await createActionChannel(root, TYPES);
  assert.ok(ch.dir.startsWith(path.join(root, 'turn-')));
  assert.equal(ch.filePath, path.join(ch.dir, 'actions.jsonl'));
  assert.equal(fs.statSync(ch.dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(ch.filePath).mode & 0o777, 0o600);
  assert.deepEqual(ch.env, { LARK_ACTIONS_FILE: ch.filePath, LARK_ACTIONS_TOKEN: ch.token });
  assert.match(ch.token, /^[0-9a-f-]{36}$/);
  assert.match(ch.promptInstructions, /LARK_ACTIONS_FILE/);
  assert.match(ch.promptInstructions, /LARK_ACTIONS_TOKEN/);
  assert.match(ch.promptInstructions, /send_message/);
  assert.doesNotMatch(ch.promptInstructions, new RegExp(ch.token), 'the token itself must only travel in the environment');
  assert.doesNotMatch(ch.promptInstructions, /claude|codex|\bagy\b/i);
  const other = await createActionChannel(root, TYPES);
  assert.notEqual(other.token, ch.token);
  assert.notEqual(other.dir, ch.dir);
});

test('a valid envelope is read; several lines accumulate in order', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.appendFileSync(ch.filePath, envelope(ch.token, [{ type: 'send_message', kind: 'file', path: '/a' }]));
  fs.appendFileSync(ch.filePath, '\n' + envelope(ch.token, [{ type: 'send_message', kind: 'image', path: '/b' }]));
  const { actions, rejected } = await readActions(ch);
  assert.deepEqual(actions, [{ type: 'send_message', kind: 'file', path: '/a' }, { type: 'send_message', kind: 'image', path: '/b' }]);
  assert.deepEqual(rejected, []);
});

test('missing or empty file → empty result', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  assert.deepEqual(await readActions(ch), { actions: [], rejected: [] });
  fs.rmSync(ch.filePath);
  assert.deepEqual(await readActions(ch), { actions: [], rejected: [] });
});

test('wrong token is rejected', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.appendFileSync(ch.filePath, envelope('00000000-0000-0000-0000-000000000000', [{ type: 'send_message' }]));
  const { actions, rejected } = await readActions(ch);
  assert.equal(actions.length, 0);
  assert.match(rejected[0].reason, /token/);
});

test('extra envelope keys, wrong version or type, and non-JSON lines are rejected', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.appendFileSync(ch.filePath, envelope(ch.token, [{ type: 'send_message' }], { chat_id: 'oc_evil' }));
  fs.appendFileSync(ch.filePath, `${JSON.stringify({ version: 2, token: ch.token, type: 'lark_action_request', actions: [] })}\n`);
  fs.appendFileSync(ch.filePath, `${JSON.stringify({ version: 1, token: ch.token, type: 'other', actions: [] })}\n`);
  fs.appendFileSync(ch.filePath, 'not json at all\n');
  fs.appendFileSync(ch.filePath, `${JSON.stringify({ version: 1, token: ch.token, type: 'lark_action_request', actions: 'nope' })}\n`);
  const { actions, rejected } = await readActions(ch);
  assert.equal(actions.length, 0);
  assert.equal(rejected.length, 5);
});

test('identity fields inside an action are rejected, at any depth', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  for (const bad of [{ chat_id: 'oc_x' }, { open_id: 'ou_x' }, { user_id: 'u' }, { caller: 'c' }, { created_by: 'x' }, { nested: { deep: [{ open_id: 'ou_y' }] } }]) {
    fs.appendFileSync(ch.filePath, envelope(ch.token, [{ type: 'send_message', ...bad }]));
  }
  fs.appendFileSync(ch.filePath, envelope(ch.token, [{ type: 'send_message', path: '/ok' }]));
  const { actions, rejected } = await readActions(ch);
  assert.deepEqual(actions, [{ type: 'send_message', path: '/ok' }]);
  assert.equal(rejected.length, 6);
  assert.ok(rejected.every((r) => /identity/.test(r.reason)));
});

test('action types outside the allowed list are rejected one by one', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.appendFileSync(ch.filePath, envelope(ch.token, [{ type: 'delete_everything' }, { type: 'send_message', path: '/ok' }, { nope: 1 }, 'string']));
  const { actions, rejected } = await readActions(ch);
  assert.deepEqual(actions, [{ type: 'send_message', path: '/ok' }]);
  assert.equal(rejected.length, 3);
});

test('at most 5 actions per turn; the rest are rejected', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.appendFileSync(ch.filePath, envelope(ch.token, Array.from({ length: 4 }, (_, i) => ({ type: 'send_message', path: `/f${i}` }))));
  fs.appendFileSync(ch.filePath, envelope(ch.token, Array.from({ length: 4 }, (_, i) => ({ type: 'send_message', path: `/g${i}` }))));
  const { actions, rejected } = await readActions(ch);
  assert.deepEqual(actions.map((a) => a.path), ['/f0', '/f1', '/f2', '/f3', '/g0']);
  assert.equal(rejected.length, 3);
  assert.ok(rejected.every((r) => /at most 5/.test(r.reason)));
});

test('an oversized actions file is refused instead of read', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.writeFileSync(ch.filePath, 'x'.repeat(2 * 1024 * 1024));
  const { actions, rejected } = await readActions(ch);
  assert.equal(actions.length, 0);
  assert.match(rejected[0].reason, /too large/);
});

test('cleanup removes the turn directory and is safe to call twice', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  await ch.cleanup();
  assert.equal(fs.existsSync(ch.dir), false);
  await ch.cleanup();
});

test('sweepStaleTurns only removes expired turn directories', async () => {
  const root = turnsDir();
  const old = await createActionChannel(root, TYPES);
  const fresh = await createActionChannel(root, TYPES);
  fs.mkdirSync(path.join(root, 'not-a-turn'));
  const past = new Date(Date.now() - 13 * 3600 * 1000);
  fs.utimesSync(old.dir, past, past);
  fs.utimesSync(path.join(root, 'not-a-turn'), past, past);
  assert.equal(await sweepStaleTurns(root, 12 * 3600 * 1000), 1);
  assert.deepEqual([fs.existsSync(old.dir), fs.existsSync(fresh.dir), fs.existsSync(path.join(root, 'not-a-turn'))], [false, true, true]);
  assert.equal(await sweepStaleTurns(path.join(root, 'missing'), 1000), 0);
});

test('a symlink in place of the actions file is refused, not followed', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  const outside = path.join(path.dirname(ch.dir), 'outside.jsonl');
  fs.writeFileSync(outside, envelope(ch.token, [{ type: 'send_message', path: '/smuggled' }]));
  fs.rmSync(ch.filePath);
  fs.symlinkSync(outside, ch.filePath);
  const { actions, rejected } = await readActions(ch);
  assert.deepEqual(actions, []);
  assert.match(rejected[0].reason, /regular file/);
});

test('a FIFO in place of the actions file does not block the connector', async () => {
  const { execFileSync } = await import('node:child_process');
  const ch = await createActionChannel(turnsDir(), TYPES);
  fs.rmSync(ch.filePath);
  execFileSync('mkfifo', [ch.filePath]);
  const started = Date.now();
  const { actions, rejected } = await readActions(ch);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(actions, []);
  assert.match(rejected[0].reason, /regular file/);
});

test('turns of one conversation share a parent directory that outlives them; each turn has its own inside it', async () => {
  const root = turnsDir();
  const first = await createActionChannel(root, TYPES, 'chat:oc_1');
  const second = await createActionChannel(root, TYPES, 'chat:oc_1');
  const other = await createActionChannel(root, TYPES, 'chat:oc_1:thread:omt_x');
  assert.equal(first.conversationDir, second.conversationDir);
  assert.notEqual(first.conversationDir, other.conversationDir);
  assert.equal(path.dirname(first.conversationDir), root);
  assert.equal(path.dirname(first.dir), first.conversationDir);
  assert.notEqual(first.dir, second.dir);
  assert.equal(first.filePath, path.join(first.dir, 'actions.jsonl'));
  assert.doesNotMatch(path.basename(first.conversationDir), /oc_1/, 'the directory name does not spell out the chat');
  assert.equal(fs.statSync(first.conversationDir).mode & 0o777, 0o700);

  await first.cleanup();
  assert.deepEqual([fs.existsSync(first.dir), fs.existsSync(second.dir), fs.existsSync(first.conversationDir)], [false, true, true],
    'a turn removes its own directory only: some agents keep every directory they were given for the rest of the conversation');
  await second.cleanup();
  assert.equal(fs.existsSync(first.conversationDir), true);

  // The same path again after everything was swept away.
  fs.rmSync(first.conversationDir, { recursive: true });
  const again = await createActionChannel(root, TYPES, 'chat:oc_1');
  assert.equal(again.conversationDir, first.conversationDir);
  assert.equal(fs.existsSync(again.conversationDir), true);
});

test('without a conversation, the turn directory is its own parent', async () => {
  const ch = await createActionChannel(turnsDir(), TYPES);
  assert.equal(ch.conversationDir, ch.dir);
});

test('sweepStaleTurns also clears what crashed turns left inside conversation directories, and old empty conversation directories', async () => {
  const root = turnsDir();
  const stale = await createActionChannel(root, TYPES, 'chat:oc_stale');
  const live = await createActionChannel(root, TYPES, 'chat:oc_live');
  const idle = await createActionChannel(root, TYPES, 'chat:oc_idle');
  await idle.cleanup();
  const past = new Date(Date.now() - 13 * 3600 * 1000);
  fs.utimesSync(stale.dir, past, past);
  fs.utimesSync(idle.conversationDir, past, past);
  assert.equal(await sweepStaleTurns(root, 12 * 3600 * 1000), 2);
  assert.deepEqual([fs.existsSync(stale.dir), fs.existsSync(live.dir), fs.existsSync(idle.conversationDir), fs.existsSync(live.conversationDir)], [false, true, false, true]);
});

test('the sweep only looks where the connector itself creates directories', async () => {
  const root = turnsDir();
  const victim = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-victim-'));
  fs.mkdirSync(path.join(victim, 'turn-old-project'));
  fs.writeFileSync(path.join(victim, 'turn-old-project', 'keep.txt'), 'x');
  const ch = await createActionChannel(root, TYPES, 'chat:oc_1');
  // What an agent with write access to its conversation directory could plant.
  fs.symlinkSync(victim, path.join(ch.conversationDir, 'c-0123456789abcdef01234567'));
  fs.symlinkSync(victim, path.join(root, 'c-not-ours'));
  fs.symlinkSync(victim, path.join(root, 'c-0123456789abcdef01234567'));
  fs.mkdirSync(path.join(ch.conversationDir, 'c-aaaaaaaaaaaaaaaaaaaaaaaa', 'turn-nested'), { recursive: true });
  const past = new Date(Date.now() - 13 * 3600 * 1000);
  for (const p of [path.join(victim, 'turn-old-project'), path.join(ch.conversationDir, 'c-aaaaaaaaaaaaaaaaaaaaaaaa', 'turn-nested'), ch.dir]) fs.utimesSync(p, past, past);
  assert.equal(await sweepStaleTurns(root, 12 * 3600 * 1000), 1, 'only the stale turn directory of the conversation');
  assert.equal(fs.existsSync(path.join(victim, 'turn-old-project', 'keep.txt')), true, 'nothing outside is touched through a link');
  assert.equal(fs.existsSync(path.join(ch.conversationDir, 'c-aaaaaaaaaaaaaaaaaaaaaaaa', 'turn-nested')), true, 'no descent below a conversation directory');
});

test('a conversation directory that is swept away while a turn is being set up is simply created again', async () => {
  const root = turnsDir();
  const first = await createActionChannel(root, TYPES, 'chat:oc_1');
  await first.cleanup();
  const realMkdtemp = fs.promises.mkdtemp;
  let calls = 0;
  (fs.promises as { mkdtemp: unknown }).mkdtemp = async (...args: Parameters<typeof realMkdtemp>) => {
    if (++calls === 1) fs.rmSync(first.conversationDir, { recursive: true, force: true }); // the sweep lands here
    return realMkdtemp(...args);
  };
  try {
    const again = await createActionChannel(root, TYPES, 'chat:oc_1');
    assert.equal(fs.existsSync(again.filePath), true);
  } finally {
    (fs.promises as { mkdtemp: unknown }).mkdtemp = realMkdtemp;
  }
});
