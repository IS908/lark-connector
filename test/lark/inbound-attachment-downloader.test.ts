// Ported from codex-lark-plugin v2.22.0: scripts/inbound-attachment-downloader-smoke.ts
// The body below is the reference smoke script wrapped in one node:test case; it is left unindented so it diffs cleanly against the source.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSdkImageDownloads } from '../../src/infra/lark/inbound-attachment-downloader.js';
import type { InboundAttachmentMessage } from '../../src/infra/lark/inbound-attachment-downloader.js';

test('inbound-attachment-downloader smoke', async () => {
const writes: Array<{ data: unknown; filePath: string; maxBytes?: number; timeoutMs?: number }> = [];
const downloads: Array<{ messageId: string; fileKey: string; resourceType: 'image' | 'file' }> = [];

const makeOptions = () => ({
  inboxDir: '/tmp/codex-lark-inbox-test',
  now: () => 123456789,
  maxBytes: 10,
  timeoutMs: 20,
  log: () => {},
  writeResource: async (
    data: unknown,
    filePath: string,
    options: { maxBytes?: number; timeoutMs?: number },
  ) => {
    writes.push({ data, filePath, ...options });
  },
});

const makeTransport = (failKey?: string) => ({
  downloadResource: async (messageId: string, fileKey: string, resourceType: 'image' | 'file') => {
    downloads.push({ messageId, fileKey, resourceType });
    if (fileKey === failKey) throw new Error('download failed');
    return Buffer.from(`${messageId}:${fileKey}:${resourceType}`);
  },
});

{
  downloads.length = 0;
  writes.length = 0;
  const message: InboundAttachmentMessage = { messageId: 'om_sdk', chatId: 'oc_test' };

  await addSdkImageDownloads(
    message,
    [
      { type: 'image', fileKey: 'img_one', fileName: 'one.png' },
      { type: 'file', fileKey: 'file_skip', fileName: 'skip.pdf' },
      { type: 'image', fileKey: 'img_two', fileName: 'two/name.png' },
      { type: 'image', fileName: 'missing-key.png' },
    ],
    makeTransport(),
    makeOptions(),
  );

  assert.deepEqual(downloads, [
    { messageId: 'om_sdk', fileKey: 'img_one', resourceType: 'image' },
    { messageId: 'om_sdk', fileKey: 'img_two', resourceType: 'image' },
  ]);
  assert.equal(message.imagePath, undefined);
  assert.deepEqual(message.imagePaths, [
    '/tmp/codex-lark-inbox-test/oc_test/123456789-img_one-one.png',
    '/tmp/codex-lark-inbox-test/oc_test/123456789-img_two-two_name.png',
  ]);
  assert.deepEqual(message.downloadedImageFileKeys, ['img_one', 'img_two']);
}

{
  downloads.length = 0;
  writes.length = 0;
  const message: InboundAttachmentMessage = { messageId: 'om_best_effort', chatId: 'oc_test' };

  await addSdkImageDownloads(
    message,
    [
      { type: 'image', fileKey: 'img_ok', fileName: 'ok.png' },
      { type: 'image', fileKey: 'img_fail', fileName: 'fail.png' },
    ],
    makeTransport('img_fail'),
    makeOptions(),
  );

  assert.equal(message.imagePath, '/tmp/codex-lark-inbox-test/oc_test/123456789-img_ok-ok.png');
  assert.equal(message.imagePaths, undefined);
  assert.deepEqual(message.downloadedImageFileKeys, ['img_ok']);
}
});
