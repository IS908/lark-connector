// Which files a chat's turn may read: its own directories, never another chat's and never the connector's state.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatDirName, deniedPaths, readBoundary } from '../src/domain/chat-files.js';

const HOME = '/data/connector';
const PROTECTED = [`${HOME}/.env`, `${HOME}/sessions`];
const AREAS = [`${HOME}/inbox`, `${HOME}/turns`, `${HOME}/workdir`];
const boundary = (own: string[], areas = AREAS) => readBoundary({ protectedPaths: PROTECTED, chatAreas: areas, own });

test('a chat directory name never leaves its parent', () => {
  assert.equal(chatDirName('oc_abc-123'), 'oc_abc-123');
  assert.equal(chatDirName('../../etc'), '______etc');
  assert.equal(chatDirName('a/b\\c'), 'a_b_c');
  assert.equal(chatDirName(''), '_');
  assert.equal(chatDirName('..'), '__');
});

test('the chat areas are denied and only the turn\'s own directories inside them stay readable', () => {
  const own = [`${HOME}/workdir/oc_a`, `${HOME}/turns/turn-1`, `${HOME}/inbox/oc_a`];
  const b = boundary(own);
  assert.deepEqual(deniedPaths(b), [...PROTECTED, ...AREAS]);
  assert.deepEqual(b.allowed, own);
});

test('an own directory outside every chat area needs no exception', () => {
  const b = boundary(['/projects/site', `${HOME}/turns/turn-1`]);
  assert.deepEqual(b.allowed, [`${HOME}/turns/turn-1`]);
  assert.deepEqual(deniedPaths(b), [...PROTECTED, ...AREAS]);
});

test('a chat that was given a whole area, or a directory containing it, keeps that area readable', () => {
  const whole = boundary([`${HOME}/workdir`, `${HOME}/turns/turn-1`]);
  assert.deepEqual(whole.otherChats, [`${HOME}/inbox`, `${HOME}/turns`]);
  assert.deepEqual(whole.allowed, [`${HOME}/turns/turn-1`]);
  const above = boundary(['/data', `${HOME}/turns/turn-1`]);
  assert.deepEqual(above.otherChats, [], 'every area lies inside the directory the chat was given');
  assert.deepEqual(above.allowed, []);
  assert.deepEqual(above.protectedPaths, PROTECTED, 'the connector\'s own state stays denied whatever the chat was given');
});

test('an own directory is never an exception when it would reopen protected state', () => {
  // Inside a protected directory.
  assert.deepEqual(boundary([`${HOME}/sessions/x`]).allowed, []);
  // Containing a protected path while lying inside a chat area.
  const b = readBoundary({ protectedPaths: ['/w/root/oc_a/secret'], chatAreas: ['/w/root'], own: ['/w/root/oc_a'] });
  assert.deepEqual(b.allowed, []);
});

test('a name that only shares a prefix is not inside', () => {
  const b = boundary([`${HOME}/workdir-other/x`, `${HOME}/workdir/oc_a`]);
  assert.deepEqual(b.allowed, [`${HOME}/workdir/oc_a`]);
});

test('duplicates and trailing separators do not produce duplicate entries', () => {
  const b = boundary([`${HOME}/workdir/oc_a/`, `${HOME}/workdir/oc_a`, `${HOME}/turns/turn-1`]);
  assert.deepEqual(b.allowed, [`${HOME}/workdir/oc_a`, `${HOME}/turns/turn-1`]);
});
