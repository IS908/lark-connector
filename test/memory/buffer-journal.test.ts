import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock, test } from 'node:test';
import { appConfig } from '../../src/config.js';
import { BufferJournal } from '../../src/infra/memory/buffer-journal.js';
import { ConversationBuffer, type BufferedMessage, type ConversationFlushRequest } from '../../src/infra/memory/buffer.js';

const HOUR_MS = 60 * 60 * 1000;
const tmpDir = (name: string): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), `buffer-journal-${name}-`)), 'buffer');
const mode = (p: string): number => fs.statSync(p).mode & 0o777;
const texts = (buffer: ConversationBuffer, chatId: string): string[] => buffer.getMessages(chatId).map((m) => m.text);

function message(text: string, extra: Partial<BufferedMessage> = {}): BufferedMessage {
  const now = Date.now();
  return { role: 'user', senderId: 'ou_a', text, timestamp: new Date(now).toISOString(), timestampMs: now, ...extra };
}

/** A buffer over the journal in `dir`, as a process that has just started would have it. */
function started(dir: string, onFlush?: (request: ConversationFlushRequest) => void, now?: number): ConversationBuffer {
  const buffer = new ConversationBuffer({ journal: new BufferJournal(dir) });
  buffer.setFlushHandler(async (request) => { onFlush?.(request); return { summary: 'summary' }; });
  buffer.restore(now);
  return buffer;
}

/** Everything the journal has on disk, as one string. */
function onDisk(dir: string): string {
  if (!fs.existsSync(dir)) return '';
  return fs.readdirSync(dir).map((name) => fs.readFileSync(path.join(dir, name), 'utf8')).join('\n');
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function withFakeTimers(run: () => Promise<void>): () => Promise<void> {
  return async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    const original = console.error;
    console.error = () => {};
    try {
      await run();
    } finally {
      console.error = original;
      mock.timers.reset();
    }
  };
}

test('what was recorded is there again after a restart, in order, per chat', () => {
  const dir = tmpDir('restart');
  const before = started(dir);
  before.record('oc_1', message('first', { messageId: 'om_1', threadId: 'omt_t' }));
  before.record('oc_2', message('other chat'));
  before.record('oc_1', message('second', { role: 'assistant', senderId: 'bot' }));
  before.stop();

  const after = started(dir);

  assert.deepEqual(texts(after, 'oc_1'), ['first', 'second']);
  assert.deepEqual(texts(after, 'oc_2'), ['other chat']);
  const [first, second] = after.getMessages('oc_1');
  assert.deepEqual([first!.messageId, first!.threadId, first!.role], ['om_1', 'omt_t', 'user']);
  assert.deepEqual([second!.role, second!.senderId], ['assistant', 'bot']);
  after.stop();
});

test('a buffer without a journal restores nothing and writes nothing', () => {
  const buffer = new ConversationBuffer();
  buffer.record('oc_1', message('kept in memory only'));
  assert.equal(buffer.restore(), 0);
  assert.deepEqual(texts(buffer, 'oc_1'), ['kept in memory only']);
  buffer.stop();
});

test('what a flush archived is not there after a restart; what came in meanwhile is', async () => {
  const dir = tmpDir('flush');
  const original = console.error;
  console.error = () => {};
  try {
    const before = new ConversationBuffer({ journal: new BufferJournal(dir) });
    before.setFlushHandler(async () => {
      before.record('oc_1', message('arrived during the flush'));
      return { summary: 'summary' };
    });
    before.record('oc_1', message('archived'));
    await before.flushNow('oc_1');
    before.stop();
  } finally {
    console.error = original;
  }

  const after = started(dir);
  assert.deepEqual(texts(after, 'oc_1'), ['arrived during the flush']);
  after.stop();
});

test('a chat whose buffer was archived completely leaves no file behind', async () => {
  const dir = tmpDir('empty');
  const original = console.error;
  console.error = () => {};
  try {
    const buffer = started(dir);
    buffer.record('oc_1', message('archived'));
    await buffer.flushNow('oc_1');
    buffer.stop();
  } finally {
    console.error = original;
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('clear() and dropOldest() are reflected on disk', () => {
  const dir = tmpDir('drop');
  const before = started(dir);
  for (const text of ['a', 'b', 'c']) before.record('oc_1', message(text));
  before.record('oc_2', message('cleared'));
  before.dropOldest('oc_1', 2);
  before.clear('oc_2');
  before.stop();

  const after = started(dir);
  assert.deepEqual(texts(after, 'oc_1'), ['b', 'c']);
  assert.deepEqual(texts(after, 'oc_2'), []);
  after.stop();
});

test('the journal is 0600 inside a 0700 directory, and a chat id never becomes a path', () => {
  const dir = tmpDir('mode');
  const buffer = started(dir);
  buffer.record('../../escape', message('x'));
  buffer.stop();

  assert.equal(mode(dir), 0o700);
  const names = fs.readdirSync(dir);
  assert.equal(names.length, 1);
  assert.match(names[0]!, /^[0-9a-f]{32}\.jsonl$/);
  assert.equal(mode(path.join(dir, names[0]!)), 0o600);
  assert.deepEqual(texts(started(dir), '../../escape'), ['x']);
});

test('credential-like lines are left out of what goes to disk; the running process still has them', () => {
  const dir = tmpDir('secret');
  const before = started(dir);
  before.record('oc_1', message('deploy notes\npassword: hunter2-very-secret\nship on Friday'));
  before.stop();

  assert.match(texts(before, 'oc_1')[0]!, /hunter2-very-secret/);
  assert.doesNotMatch(onDisk(dir), /hunter2-very-secret/);
  assert.deepEqual(texts(started(dir), 'oc_1'), ['deploy notes\nship on Friday']);
});

test('a message that is nothing but credential material is not written at all', () => {
  const dir = tmpDir('secret-only');
  const before = started(dir);
  before.record('oc_1', message('password: hunter2-very-secret'));
  before.record('oc_1', message('hello'));
  before.stop();

  assert.deepEqual(texts(started(dir), 'oc_1'), ['hello']);
});

test('a damaged line is skipped and the rest is restored', () => {
  const dir = tmpDir('damaged');
  const before = started(dir);
  before.record('oc_1', message('one'));
  before.record('oc_1', message('two'));
  before.stop();
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  fs.appendFileSync(file, '{"chatId":"oc_1","message":{"role":"user","text":"cut off in the mid');

  assert.deepEqual(texts(started(dir), 'oc_1'), ['one', 'two']);
});

test('a line cut off by a crash does not swallow the turn recorded after the restart', () => {
  const dir = tmpDir('cut-off');
  const before = started(dir);
  before.record('oc_1', message('one'));
  before.stop();
  const file = path.join(dir, fs.readdirSync(dir)[0]!);
  fs.appendFileSync(file, '{"chatId":"oc_1","message":{"role":"user","text":"cut off in the mid');

  const restarted = started(dir);
  restarted.record('oc_1', message('after the restart'));
  restarted.stop();

  assert.deepEqual(texts(started(dir), 'oc_1'), ['one', 'after the restart']);
});

test('a journal that cannot be written does not stop the conversation', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buffer-journal-blocked-'));
  const blocked = path.join(root, 'file');
  fs.writeFileSync(blocked, 'not a directory');
  const logs: string[] = [];
  const buffer = new ConversationBuffer({ journal: new BufferJournal(path.join(blocked, 'buffer'), (line) => logs.push(line)) });

  buffer.record('oc_1', message('still buffered'));
  buffer.record('oc_1', message('and this'));

  assert.deepEqual(texts(buffer, 'oc_1'), ['still buffered', 'and this']);
  assert.equal(logs.length, 1, 'the failure is reported once, not per message');
  buffer.stop();
});

test('a restored chat is archived once its inactivity period, counted from its last message, is over', withFakeTimers(async () => {
  const dir = tmpDir('timer');
  const inactivityMs = appConfig.inactivityHours * HOUR_MS;
  const now = Date.now();
  const before = new ConversationBuffer({ journal: new BufferJournal(dir) });
  before.record('oc_1', message('an hour old', { timestampMs: now - HOUR_MS }));
  before.stop();

  const flushed: string[] = [];
  const after = started(dir, (request) => flushed.push(request.chatId), now);

  mock.timers.tick(inactivityMs - HOUR_MS - 1);
  await settle();
  assert.deepEqual(flushed, [], 'not before the period is over');
  mock.timers.tick(1);
  await settle();
  assert.deepEqual(flushed, ['oc_1']);
  after.stop();
}));

test('a restored chat that has been idle for longer than the period is archived shortly after the start, not at once', withFakeTimers(async () => {
  const dir = tmpDir('overdue');
  const before = new ConversationBuffer({ journal: new BufferJournal(dir) });
  before.record('oc_1', message('from yesterday', { timestampMs: Date.now() - 24 * HOUR_MS }));
  before.stop();

  const flushed: string[] = [];
  const after = started(dir, (request) => flushed.push(request.chatId));

  await settle();
  assert.deepEqual(flushed, [], 'the start itself does not run a summary');
  mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(flushed, ['oc_1']);
  after.stop();
}));
