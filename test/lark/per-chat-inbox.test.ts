// Attachments are stored per chat, and the sweep covers the per-chat directories.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { addSdkFileDownloads, addSdkImageDownloads, type InboundAttachmentMessage } from '../../src/infra/lark/inbound-attachment-downloader.js';
import { sweepInbox } from '../../src/infra/lark/resource-governance.js';

const tmpInbox = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'per-chat-inbox-'));
const transport = { downloadResource: async () => Buffer.from('body') };
const opts = (inboxDir: string) => ({ inboxDir, now: () => 1700000000000, log: () => {} });

test('files and images of a chat land in that chat\'s own directory', async () => {
  const inboxDir = tmpInbox();
  const a: InboundAttachmentMessage = { messageId: 'om_a', chatId: 'oc_a' };
  const b: InboundAttachmentMessage = { messageId: 'om_b', chatId: 'oc_b' };
  await addSdkFileDownloads(a, [{ type: 'file', fileKey: 'f1', fileName: 'report.pdf' }], transport, opts(inboxDir));
  await addSdkImageDownloads(a, [{ type: 'image', fileKey: 'i1', fileName: 'pic.png' }], transport, opts(inboxDir));
  await addSdkFileDownloads(b, [{ type: 'file', fileKey: 'f1', fileName: 'report.pdf' }], transport, opts(inboxDir));
  assert.deepEqual(a.filePaths, [path.join(inboxDir, 'oc_a', '1700000000000-f1-report.pdf')]);
  assert.equal(a.imagePath, path.join(inboxDir, 'oc_a', '1700000000000-i1-pic.png'));
  assert.deepEqual(b.filePaths, [path.join(inboxDir, 'oc_b', '1700000000000-f1-report.pdf')]);
  assert.equal(fs.readFileSync(a.filePaths![0], 'utf8'), 'body');
  assert.deepEqual(fs.readdirSync(inboxDir).sort(), ['oc_a', 'oc_b'], 'nothing is stored outside a chat directory');
});

test('a chat id cannot move the attachment out of the inbox', async () => {
  const inboxDir = tmpInbox();
  const m: InboundAttachmentMessage = { messageId: 'om_x', chatId: '../../outside' };
  await addSdkFileDownloads(m, [{ type: 'file', fileKey: 'f1', fileName: 'a.txt' }], transport, opts(inboxDir));
  assert.equal(path.dirname(path.dirname(m.filePaths![0])), inboxDir);
});

const age = (file: string, ms: number): void => { const t = new Date(Date.now() - ms); fs.utimesSync(file, t, t); };

test('the sweep removes old files inside chat directories and from the previous flat layout', async () => {
  const inboxDir = tmpInbox();
  fs.mkdirSync(path.join(inboxDir, 'oc_a'));
  fs.mkdirSync(path.join(inboxDir, 'oc_b'));
  for (const name of ['oc_a/old.bin', 'oc_a/new.bin', 'oc_b/old.bin', 'flat-old.bin']) fs.writeFileSync(path.join(inboxDir, name), Buffer.alloc(4));
  for (const name of ['oc_a/old.bin', 'oc_b/old.bin', 'flat-old.bin']) age(path.join(inboxDir, name), 10_000);
  const result = await sweepInbox(inboxDir, { maxAgeMs: 5_000, maxBytes: 0 });
  assert.equal(result.removedOld, 3);
  assert.deepEqual(fs.readdirSync(path.join(inboxDir, 'oc_a')), ['new.bin']);
  assert.deepEqual(fs.readdirSync(inboxDir).sort(), ['oc_a', 'oc_b'], 'an emptied chat directory is kept: removing it could race a download');
});

test('the size limit counts every chat together and removes the oldest files first', async () => {
  const inboxDir = tmpInbox();
  fs.mkdirSync(path.join(inboxDir, 'oc_a'));
  fs.mkdirSync(path.join(inboxDir, 'oc_b'));
  const files: Array<[string, number]> = [['oc_a/oldest.bin', 4_000], ['oc_b/middle.bin', 3_000], ['oc_a/newest.bin', 1_000]];
  for (const [name, ms] of files) { fs.writeFileSync(path.join(inboxDir, name), Buffer.alloc(6)); age(path.join(inboxDir, name), ms); }
  const result = await sweepInbox(inboxDir, { maxAgeMs: 0, maxBytes: 10 });
  assert.equal(result.removedForSize, 2);
  assert.equal(result.keptBytes, 6);
  assert.deepEqual(fs.readdirSync(path.join(inboxDir, 'oc_a')), ['newest.bin']);
  assert.deepEqual(fs.readdirSync(path.join(inboxDir, 'oc_b')), []);
});
