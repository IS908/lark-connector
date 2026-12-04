import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { ActionContext } from '../src/infra/actions/action-channel.js';
import { sendMessageHandler } from '../src/infra/actions/send-message.js';
import type { ReplyRequest, ReplySendResult } from '../src/infra/lark/reply-sender.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'send-message-test-'));
const file = (name: string): string => { const p = path.join(dir, name); fs.writeFileSync(p, 'data'); return p; };
const ctx = (over: Partial<ActionContext> = {}): ActionContext => ({ chatId: 'oc_1', threadId: 'omt_1', replyTo: 'om_in', senderId: 'ou_1', cwd: dir, currentImagePaths: [], ...over });

function setup(result: Partial<ReplySendResult> = {}) {
  const sent: ReplyRequest[] = [];
  const handler = sendMessageHandler({
    sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', fileSentCount: 1, ...result }; },
  });
  return { sent, handler };
}

test('handler identity and usage', () => {
  const { handler } = setup();
  assert.equal(handler.type, 'send_message');
  assert.match(handler.usage, /"type":"send_message"/);
  assert.match(handler.usage, /local_path/);
});

test('file from an absolute path goes to the turn\'s chat and thread', async () => {
  const { sent, handler } = setup();
  const p = file('report.pdf');
  const r = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: p, text: 'here it is' } }, ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(sent, [{ chat_id: 'oc_1', text: 'here it is', reply_to: 'om_in', thread_id: 'omt_1', files: [{ path: p, type: 'file' }] }]);
});

test('image; relative paths resolve against the turn cwd; reply_in_thread false drops the thread', async () => {
  const { sent, handler } = setup();
  file('chart.png');
  const r = await handler.handle({ type: 'send_message', message: { kind: 'image', source: 'local_path', path: 'chart.png' }, reply_in_thread: false }, ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(sent, [{ chat_id: 'oc_1', text: '', reply_to: 'om_in', files: [{ path: path.join(dir, 'chart.png'), type: 'image' }] }]);
});

test('current_message:first_image re-sends the inbound image', async () => {
  const { sent, handler } = setup();
  const p = file('inbound.png');
  const r = await handler.handle({ type: 'send_message', message: { kind: 'image', source: 'current_message:first_image' } }, ctx({ currentImagePaths: [p] }));
  assert.equal(r.ok, true);
  assert.deepEqual(sent[0].files, [{ path: p, type: 'image' }]);
  const none = await handler.handle({ type: 'send_message', message: { kind: 'image', source: 'current_message:first_image' } }, ctx());
  assert.equal(none.ok, false);
  assert.equal(sent.length, 1);
});

test('rich message: ordered text and image parts', async () => {
  const { sent, handler } = setup();
  const p = file('fig.png');
  const r = await handler.handle({ type: 'send_message', message: { kind: 'rich', parts: [{ type: 'text', text: 'before' }, { type: 'image', source: 'local_path', path: p, alt: 'figure' }, { type: 'text', text: 'after' }] } }, ctx());
  assert.equal(r.ok, true);
  assert.deepEqual(sent[0].richParts, [{ type: 'text', text: 'before' }, { type: 'image', path: p, alt: 'figure' }, { type: 'text', text: 'after' }]);
  assert.equal(sent[0].files, undefined);
});

test('missing file, directory, or missing path → not sent, with a reason', async () => {
  const { sent, handler } = setup();
  const cases = [
    { kind: 'file', source: 'local_path', path: path.join(dir, 'nope.bin') },
    { kind: 'file', source: 'local_path', path: dir },
    { kind: 'file', source: 'local_path' },
    { kind: 'rich', parts: [{ type: 'image', source: 'local_path', path: path.join(dir, 'nope.png') }] },
  ];
  for (const message of cases) {
    const r = await handler.handle({ type: 'send_message', message }, ctx());
    assert.equal(r.ok, false, JSON.stringify(message));
    assert.ok(r.message.length > 0);
  }
  assert.equal(sent.length, 0);
});

test('malformed actions are refused without sending', async () => {
  const { sent, handler } = setup();
  for (const action of [
    { type: 'send_message' },
    { type: 'send_message', message: { kind: 'video', source: 'local_path', path: '/x' } },
    { type: 'send_message', message: { kind: 'file', source: 'ftp', path: '/x' } },
    { type: 'send_message', message: { kind: 'rich', parts: [] } },
    { type: 'send_message', message: { kind: 'file', source: 'local_path', path: '/x' }, extra: true },
  ]) {
    const r = await handler.handle(action, ctx());
    assert.equal(r.ok, false, JSON.stringify(action));
  }
  assert.equal(sent.length, 0);
});

test('quoted_message:first_image is refused as not supported yet', async () => {
  const { handler } = setup();
  const r = await handler.handle({ type: 'send_message', message: { kind: 'image', source: 'quoted_message:first_image' } }, ctx());
  assert.equal(r.ok, false);
  assert.match(r.message, /not supported/);
});

test('delivery problems are reported as failures', async () => {
  const p = file('a.txt');
  const action = { type: 'send_message', message: { kind: 'file', source: 'local_path', path: p } };
  assert.equal((await setup({ isError: true, errorText: 'no permission' }).handler.handle(action, ctx())).message, 'no permission');
  assert.equal((await setup({ fileSentCount: 0 }).handler.handle(action, ctx())).ok, false);
  const throwing = sendMessageHandler({ sendReply: async () => { throw new Error('network down'); } });
  const r = await throwing.handle(action, ctx());
  assert.deepEqual([r.ok, /network down/.test(r.message)], [false, true]);
});

test("the connector's own private files are never sent, not even through a symlink or a relative path", async () => {
  const secretDir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'connector-home-'));
  const envFile = path.join(secretDir, '.env');
  fs.writeFileSync(envFile, 'LARK_APP_SECRET=x');
  fs.mkdirSync(path.join(secretDir, 'sessions'));
  fs.writeFileSync(path.join(secretDir, 'sessions', 's.json'), '{}');
  const link = path.join(dir, 'innocent.txt');
  fs.symlinkSync(envFile, link);
  const sent: ReplyRequest[] = [];
  const handler = sendMessageHandler({
    sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', fileSentCount: 1 }; },
    protectedPaths: [envFile, path.join(secretDir, 'sessions')],
  });
  for (const p of [envFile, link, path.join(secretDir, 'sessions', 's.json'), path.relative(dir, envFile)]) {
    const r = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: p } }, ctx());
    assert.equal(r.ok, false, p);
    assert.match(r.message, /not allowed/);
  }
  assert.equal(sent.length, 0);
  const ok = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: file('fine.txt') } }, ctx());
  assert.equal(ok.ok, true);
});
