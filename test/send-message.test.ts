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

function chatLayout() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'chat-layout-'));
  const at = (...parts: string[]): string => path.join(home, ...parts);
  const put = (...parts: string[]): string => { const p = at(...parts); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'data'); return p; };
  const sent: ReplyRequest[] = [];
  const handler = sendMessageHandler({
    sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', fileSentCount: 1 }; },
    protectedPaths: [at('.env')],
    chatAreas: [at('inbox'), at('turns'), at('workdir')],
  });
  const own = ctx({ cwd: at('workdir', 'oc_1'), ownDirs: [at('workdir', 'oc_1'), at('turns', 'turn-1'), at('inbox', 'oc_1')] });
  const send = (p: string, context: ActionContext = own) => handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: p } }, context);
  return { at, put, sent, handler, own, send };
}

test('a file that belongs to another chat is never sent: attachments, work directories, turn directories, job directories', async () => {
  const { put, sent, send } = chatLayout();
  const others = [
    put('inbox', 'oc_2', 'contract.pdf'), put('workdir', 'oc_2', 'notes.md'), put('turns', 'turn-2', 'chart.png'),
    put('workdir', '_jobs', 'daily', 'out.txt'), put('inbox', 'left-from-the-flat-layout.pdf'), put('workdir', 'oc_12', 'prefix-neighbour.txt'),
  ];
  for (const p of others) {
    const r = await send(p);
    assert.equal(r.ok, false, p);
    assert.match(r.message, /another conversation/, p);
  }
  assert.equal(sent.length, 0);
});

test('the chat\'s own attachments, work files and turn files are sent', async () => {
  const { put, sent, send } = chatLayout();
  for (const p of [put('inbox', 'oc_1', 'mine.pdf'), put('workdir', 'oc_1', 'sub', 'report.md'), put('turns', 'turn-1', 'chart.png')]) {
    assert.equal((await send(p)).ok, true, p);
  }
  assert.equal(sent.length, 3);
});

test('a link inside the chat\'s own directory does not carry another chat\'s file out', async () => {
  const { at, put, sent, send } = chatLayout();
  const target = put('workdir', 'oc_2', 'notes.md');
  put('workdir', 'oc_1', 'placeholder.txt');
  const link = at('workdir', 'oc_1', 'innocent.md');
  fs.symlinkSync(target, link);
  const dirLink = at('workdir', 'oc_1', 'shortcut');
  fs.symlinkSync(at('workdir', 'oc_2'), dirLink);
  for (const p of [link, path.join(dirLink, 'notes.md'), 'innocent.md', '../oc_2/notes.md']) {
    const r = await send(p);
    assert.equal(r.ok, false, p);
    assert.match(r.message, /another conversation/, p);
  }
  assert.equal(sent.length, 0);
});

test('an own directory that is itself a link into another chat does not make that chat\'s files sendable', async () => {
  const { at, put, sent, handler } = chatLayout();
  put('inbox', 'oc_2', 'contract.pdf');
  fs.symlinkSync(at('inbox', 'oc_2'), at('inbox', 'oc_1'));
  const context = ctx({ cwd: at('workdir', 'oc_1'), ownDirs: [at('workdir', 'oc_1'), at('inbox', 'oc_1')] });
  fs.mkdirSync(at('workdir', 'oc_1'), { recursive: true });
  const r = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: at('inbox', 'oc_1', 'contract.pdf') } }, context);
  assert.equal(r.ok, false);
  assert.match(r.message, /another conversation/);
  assert.equal(sent.length, 0);
});

test('without a list of own directories only the work directory counts as the chat\'s own; the image of the current message follows the same rule', async () => {
  const { at, put, sent, handler } = chatLayout();
  const mine = put('workdir', 'oc_1', 'a.txt');
  const attachment = put('inbox', 'oc_1', 'pic.png');
  const bare = ctx({ cwd: at('workdir', 'oc_1'), currentImagePaths: [attachment] });
  const fileAction = (p: string) => ({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: p } });
  assert.equal((await handler.handle(fileAction(mine), bare)).ok, true);
  assert.equal((await handler.handle(fileAction(attachment), bare)).ok, false);
  const image = { type: 'send_message', message: { kind: 'image', source: 'current_message:first_image' } };
  assert.equal((await handler.handle(image, bare)).ok, false);
  const withInbox = ctx({ cwd: at('workdir', 'oc_1'), currentImagePaths: [attachment], ownDirs: [at('workdir', 'oc_1'), at('inbox', 'oc_1')] });
  assert.equal((await handler.handle(image, withInbox)).ok, true);
  assert.equal(sent.length, 2);
});

test('files outside the connector\'s areas are sent as before, and protected files are still refused as the connector\'s own', async () => {
  const { at, put, send } = chatLayout();
  assert.equal((await send(file('elsewhere.txt'))).ok, true);
  put('.env');
  const r = await send(at('.env'));
  assert.equal(r.ok, false);
  assert.match(r.message, /belongs to the connector itself/);
});

// ---- Review fixes: the decision is made on what the file is, not on how its path is spelled, and the upload reads what was checked.

const ALIAS = '/System/Volumes/Data';
const aliasWorks = (p: string): boolean => { try { return fs.statSync(ALIAS + p).ino === fs.statSync(p).ino; } catch { return false; } };

test('a second spelling of the same path does not get another chat\'s file or a protected file out', async (t) => {
  const { at, put, sent, send } = chatLayout();
  const foreign = put('workdir', 'oc_2', 'notes.md');
  const secret = put('.env');
  const mine = put('workdir', 'oc_1', 'mine.md');
  if (!aliasWorks(mine)) { t.skip('this system has no second spelling for the same directory'); return; }
  const other = await send(ALIAS + foreign);
  assert.equal(other.ok, false);
  assert.match(other.message, /another conversation/);
  const env = await send(ALIAS + secret);
  assert.equal(env.ok, false);
  assert.match(env.message, /belongs to the connector itself/);
  assert.equal(sent.length, 0);
  assert.equal((await send(ALIAS + mine)).ok, true, 'the chat\'s own file is still its own under the other spelling');
  assert.equal((await send(ALIAS + at('workdir', 'oc_1', 'mine.md'))).ok, true);
});

function stagedLayout() {
  const layout = chatLayout();
  const staging = layout.at('outbox');
  const uploaded: string[] = [];
  let beforeRead: () => void = () => {};
  const handler = sendMessageHandler({
    sendReply: async (request) => {
      beforeRead();
      for (const f of request.files ?? []) uploaded.push(`${path.basename(f.path)}=${fs.readFileSync(f.path, 'utf8')}`);
      for (const p of request.richParts ?? []) if (p.type === 'image') uploaded.push(`${path.basename(p.path)}=${fs.readFileSync(p.path, 'utf8')}`);
      return { sentCount: 1, statusText: 'sent', fileSentCount: (request.files?.length ?? 0) + (request.richParts?.filter((p) => p.type === 'image').length ?? 0) };
    },
    protectedPaths: [layout.at('.env'), staging],
    chatAreas: [layout.at('inbox'), layout.at('turns'), layout.at('workdir')],
    stagingDir: staging,
  });
  const send = (p: string) => handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: p } }, layout.own);
  return { ...layout, staging, uploaded, handler, send, onUpload: (fn: () => void) => { beforeRead = fn; } };
}

test('what is uploaded is what was checked: a link switched to another chat\'s file after the check changes nothing', async () => {
  const { at, put, uploaded, send, onUpload } = stagedLayout();
  const mine = put('workdir', 'oc_1', 'mine.md');
  fs.writeFileSync(mine, 'MINE');
  const foreign = put('workdir', 'oc_2', 'notes.md');
  fs.writeFileSync(foreign, 'FOREIGN');
  const link = at('workdir', 'oc_1', 'report.md');
  fs.symlinkSync(mine, link);
  onUpload(() => { fs.rmSync(link); fs.symlinkSync(foreign, link); });
  assert.equal((await send(link)).ok, true);
  assert.deepEqual(uploaded, ['report.md=MINE']);
});

test('the copy made for the upload keeps the file name and is removed afterwards, also when sending fails', async () => {
  const { put, staging, uploaded, handler, send, own } = stagedLayout();
  const mine = put('workdir', 'oc_1', 'chart.png');
  assert.equal((await send(mine)).ok, true);
  assert.deepEqual(uploaded, ['chart.png=data']);
  assert.deepEqual(fs.readdirSync(staging), []);
  const rich = await handler.handle({ type: 'send_message', message: { kind: 'rich', parts: [{ type: 'text', text: 'see' }, { type: 'image', source: 'local_path', path: mine }] } }, own);
  assert.equal(rich.ok, true);
  assert.deepEqual(fs.readdirSync(staging), []);
  const failing = sendMessageHandler({ sendReply: async () => { throw new Error('network down'); }, stagingDir: staging });
  assert.equal((await failing.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: mine } }, own)).ok, false);
  assert.deepEqual(fs.readdirSync(staging), []);
});

test('a second name for another chat\'s file inside the chat\'s own directory is refused', async () => {
  const { at, put, sent, send } = chatLayout();
  const foreign = put('workdir', 'oc_2', 'notes.md');
  put('workdir', 'oc_1', 'placeholder.txt');
  fs.linkSync(foreign, at('workdir', 'oc_1', 'mine-really.md'));
  const r = await send(at('workdir', 'oc_1', 'mine-really.md'));
  assert.equal(r.ok, false);
  assert.match(r.message, /more than one name/);
  assert.equal(sent.length, 0);
});

// Feishu takes files up to 30 MB and images up to 10 MB. Without a check here a file of any size is first
// copied aside and read into memory, and only then refused by the upload.
test('a file larger than Feishu takes is refused before anything is copied or sent, with the limit in the message', async () => {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'send-message-staging-'));
  const sent: ReplyRequest[] = [];
  const handler = sendMessageHandler({ sendReply: async (request) => { sent.push(request); return { sentCount: 1, statusText: 'sent', fileSentCount: 1 }; }, stagingDir: staging });
  const sized = (name: string, mb: number): string => { const p = path.join(dir, name); fs.writeFileSync(p, ''); fs.truncateSync(p, mb * 1024 * 1024); return p; };

  const big = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: sized('dump.bin', 31) } }, ctx());
  assert.equal(big.ok, false);
  assert.match(big.message, /30 MB/);
  const picture = await handler.handle({ type: 'send_message', message: { kind: 'image', source: 'local_path', path: sized('huge.png', 11) } }, ctx());
  assert.equal(picture.ok, false);
  assert.match(picture.message, /10 MB/);
  const inRich = await handler.handle({ type: 'send_message', message: { kind: 'rich', parts: [{ type: 'text', text: 'see' }, { type: 'image', source: 'local_path', path: sized('huge2.png', 11) }] } }, ctx());
  assert.equal(inRich.ok, false);
  assert.deepEqual([sent.length, fs.readdirSync(staging).length], [0, 0], 'nothing sent, nothing copied aside');

  const fine = await handler.handle({ type: 'send_message', message: { kind: 'file', source: 'local_path', path: sized('ok.bin', 29) } }, ctx());
  assert.equal(fine.ok, true);
});
