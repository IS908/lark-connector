// A process that ends without having been asked to leaves a line saying so: a log that just stops
// cannot be told from a machine that was switched off.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { noticeUnexpectedEnd } from '../src/bootstrap/exit-notice.js';

test('an end nobody asked for is said, with the exit code', () => {
  const proc = new EventEmitter();
  const lines: string[] = [];
  noticeUnexpectedEnd(proc, (line) => lines.push(line));
  proc.emit('exit', 0);
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, /without having been asked to stop/);
  assert.match(lines[0]!, /exit code 0/);
});

test('an end that was asked for is not said again', () => {
  const proc = new EventEmitter();
  const lines: string[] = [];
  const notice = noticeUnexpectedEnd(proc, (line) => lines.push(line));
  notice.expected();
  proc.emit('exit', 0);
  assert.deepEqual(lines, []);
});

test('a line that cannot be written does not get in the way of ending', () => {
  const proc = new EventEmitter();
  noticeUnexpectedEnd(proc, () => { throw new Error('closed'); });
  assert.doesNotThrow(() => proc.emit('exit', 1));
});
