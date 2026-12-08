import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CommentEvent, CommentReply, FetchedComment } from '@larksuite/channel';
import {
  readDocComment, sendDocCommentReply, splitDocCommentText, type DocCommentReader,
} from '../../src/infra/lark/doc-comment.js';

const reply = (id: string, ...parts: Array<string | { person: string } | { link: string }>): CommentReply => ({
  reply_id: id,
  content: {
    elements: parts.map((part) => {
      if (typeof part === 'string') return { type: 'text_run', text_run: { text: part } };
      if ('person' in part) return { type: 'person', person: { user_id: part.person } };
      return { type: 'docs_link', docs_link: { url: part.link } };
    }),
  },
});

const event = (over: Partial<CommentEvent> = {}): CommentEvent => ({
  fileToken: 'dox_1', fileType: 'docx', commentId: 'cmt_1', operator: { openId: 'ou_alice' }, mentionedBot: true, timestamp: 1_700_000_000_000, ...over,
});

function reader(over: Partial<DocCommentReader> & { fetched?: FetchedComment | null } = {}): DocCommentReader & { calls: string[] } {
  const calls: string[] = [];
  const fetched = over.fetched === undefined
    ? { commentId: 'cmt_1', replies: [reply('r_1', { person: 'ou_bot' }, ' 这段话是什么意思？')], quote: '被选中的原文', isWhole: false }
    : over.fetched;
  return {
    calls,
    comments: over.comments ?? {
      resolveTarget: async (fileToken, fileType) => { calls.push(`resolve:${fileToken}:${fileType}`); return { fileToken, fileType: fileType as 'docx' }; },
      fetch: async (target, commentId) => { calls.push(`fetch:${target.fileToken}:${commentId}`); return fetched; },
    },
    docTitle: over.docTitle ?? (async () => '季度计划'),
    docText: over.docText ?? (async () => '文档的正文'),
    storeDocText: over.storeDocText ?? (async (chatId, text) => { calls.push(`store:${chatId}:${text}`); return '/inbox/doc_dox_1/document.txt'; }),
  };
}

test('a new comment that mentions the bot becomes a message of its own conversation', async () => {
  const deps = reader();
  const result = await readDocComment(event(), deps);

  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  const { message } = result;
  assert.deepEqual(
    [message.chatId, message.chatType, message.messageType, message.threadId, message.sessionThread, message.messageId, message.senderId],
    ['doc:dox_1', 'doc_comment', 'doc_comment', 'cmt_1', 'cmt_1', 'cmt_1', 'ou_alice'],
  );
  assert.equal(message.text, '这段话是什么意思？', 'the mention itself is not part of what was said');
  assert.equal(message.currentUserText, '这段话是什么意思？');
  assert.equal(message.timestampMs, 1_700_000_000_000);
  assert.deepEqual(message.docComment, {
    fileToken: 'dox_1', fileType: 'docx', commentId: 'cmt_1',
    target: { fileToken: 'dox_1', fileType: 'docx' }, isWhole: false,
    docTitle: '季度计划', selectedText: '被选中的原文', earlierReplies: [], docTextPath: '/inbox/doc_dox_1/document.txt',
  });
  assert.equal(result.ackReplyId, 'r_1');
});

test('a reply in a comment thread carries the replies before it, and is answered in the same conversation', async () => {
  const deps = reader({
    fetched: {
      commentId: 'cmt_1', isWhole: false, quote: '原文',
      replies: [reply('r_1', '第一条评论'), reply('r_2', '第二条'), reply('r_3', { person: 'ou_bot' }, '/b 接着说', { link: 'https://example.test/doc' }), reply('r_4', '之后的')],
    },
  });
  const result = await readDocComment(event({ replyId: 'r_3' }), deps);

  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.messageId, 'r_3');
  assert.equal(result.message.threadId, 'cmt_1');
  assert.equal(result.message.text, '/b 接着说https://example.test/doc');
  assert.deepEqual(result.message.docComment?.earlierReplies, ['第一条评论', '第二条']);
  assert.equal(result.message.docComment?.replyId, 'r_3');
  assert.equal(result.ackReplyId, 'r_3');
});

test('a document inside a wiki is read and answered through the document behind it', async () => {
  const deps = reader({
    comments: {
      resolveTarget: async () => ({ fileToken: 'dox_behind', fileType: 'docx' }),
      fetch: async (target) => ({ commentId: 'cmt_1', replies: [reply('r_1', `asked on ${target.fileToken}`)], isWhole: true }),
    },
  });
  const result = await readDocComment(event({ fileToken: 'wiki_node' }), deps);

  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.chatId, 'doc:wiki_node', 'the conversation is named after what the event named');
  assert.deepEqual(result.message.docComment?.target, { fileToken: 'dox_behind', fileType: 'docx' });
  assert.equal(result.message.docComment?.isWhole, true);
  assert.equal(result.message.text, 'asked on dox_behind');
});

test('a file type the comment API does not cover is reported as unsupported', async () => {
  const deps = reader({ comments: { resolveTarget: async () => null, fetch: async () => { throw new Error('not reached'); } } });
  assert.deepEqual(await readDocComment(event({ fileType: 'bitable' }), deps), { kind: 'unsupported' });
});

test('a comment that cannot be read is reported with where an answer could still go', async () => {
  for (const fetch of [async () => null, async () => { throw new Error('403'); }]) {
    const deps = reader({ comments: { resolveTarget: async (fileToken) => ({ fileToken, fileType: 'docx' }), fetch } });
    assert.deepEqual(await readDocComment(event(), deps), { kind: 'unreadable', target: { fileToken: 'dox_1', fileType: 'docx' } });
  }
});

test('a reply that is not among the ones the thread returned is reported as missing, not as unreadable', async () => {
  const deps = reader({ fetched: { commentId: 'cmt_1', replies: [reply('r_1', 'x')], isWhole: false } });
  assert.deepEqual(await readDocComment(event({ replyId: 'r_9' }), deps), { kind: 'missing', target: { fileToken: 'dox_1', fileType: 'docx' } });
});

test('a comment that only mentions the bot is still a message: the selected text may be all there is to say', async () => {
  const deps = reader({ fetched: { commentId: 'cmt_1', replies: [reply('r_1', { person: 'ou_bot' }, '  ')], quote: '被选中的原文', isWhole: false } });
  const result = await readDocComment(event(), deps);

  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  assert.equal(result.message.text, '');
  assert.equal(result.message.docComment?.noText, true);
  assert.equal(result.message.docComment?.selectedText, '被选中的原文');
});

test('the time of a comment is in milliseconds whatever unit the event used, and now when it gave none that makes sense', async () => {
  const at = async (timestamp: number): Promise<number | undefined> => {
    const result = await readDocComment(event({ timestamp }), reader());
    return result.kind === 'message' ? result.message.timestampMs : undefined;
  };
  assert.equal(await at(1_700_000_000_000), 1_700_000_000_000);
  assert.equal(await at(1_700_000_000), 1_700_000_000_000, 'seconds');
  const before = Date.now();
  for (const odd of [0, -5, Number.NaN]) {
    const value = await at(odd);
    assert.ok(value !== undefined && value >= before && value <= Date.now() + 1000, `${odd} → ${value}`);
  }
});

test('the text of a docx document is stored for the turn; other types get none, and say why', async () => {
  const sheet = reader({
    comments: {
      resolveTarget: async (fileToken) => ({ fileToken, fileType: 'sheet' }),
      fetch: async () => ({ commentId: 'cmt_1', replies: [reply('r_1', 'x')], isWhole: false }),
    },
    docText: async () => { throw new Error('must not be asked for a sheet'); },
  });
  const onSheet = await readDocComment(event({ fileType: 'sheet' }), sheet);
  assert.equal(onSheet.kind, 'message');
  if (onSheet.kind === 'message') {
    assert.equal(onSheet.message.docComment?.docTextPath, undefined);
    assert.equal(onSheet.message.docComment?.docTextUnavailable, 'unsupported-type');
  }

  for (const docText of [async () => { throw new Error('403'); }, async () => '   ']) {
    const result = await readDocComment(event(), reader({ docText }));
    assert.equal(result.kind, 'message');
    if (result.kind === 'message') {
      assert.equal(result.message.docComment?.docTextPath, undefined);
      assert.equal(result.message.docComment?.docTextUnavailable, 'unreadable');
    }
  }
});

test('a title that cannot be read is simply absent', async () => {
  const result = await readDocComment(event(), reader({ docTitle: async () => { throw new Error('403'); } }));
  assert.equal(result.kind, 'message');
  if (result.kind === 'message') assert.equal(result.message.docComment?.docTitle, undefined);
});

test('long selected text, long comments and long threads are cut', async () => {
  const long = 'a'.repeat(20_000);
  const many = Array.from({ length: 40 }, (_, i) => reply(`r_${i}`, `reply ${i} ${'b'.repeat(900)}`));
  const deps = reader({ fetched: { commentId: 'cmt_1', isWhole: false, quote: long, replies: [...many, reply('r_last', long)] } });
  const result = await readDocComment(event({ replyId: 'r_last' }), deps);

  assert.equal(result.kind, 'message');
  if (result.kind !== 'message') return;
  const bytes = (s: string): number => Buffer.byteLength(s, 'utf8');
  assert.ok(bytes(result.message.text) < 8_300, `body ${bytes(result.message.text)}`);
  assert.ok(bytes(result.message.docComment!.selectedText!) < 8_300);
  const earlier = result.message.docComment!.earlierReplies!;
  assert.ok(earlier.length <= 20, `kept ${earlier.length}`);
  assert.match(earlier[earlier.length - 1]!, /^reply 39 /, 'the replies nearest to the question are the ones kept');
  assert.ok(bytes(earlier.join('')) < 8_300);
});

test('a long answer is split at line breaks and spaces into pieces a comment can hold', () => {
  assert.deepEqual(splitDocCommentText('  short  '), ['short']);
  assert.deepEqual(splitDocCommentText('   '), []);
  const pieces = splitDocCommentText(`${'一'.repeat(900)}\n${'二'.repeat(900)}\n${'三'.repeat(300)}`);
  assert.deepEqual(pieces.map((p) => p.length), [900, 900, 300]);
  const unbroken = splitDocCommentText('x'.repeat(2500));
  assert.deepEqual(unbroken.map((p) => p.length), [1000, 1000, 500]);
});

test('an answer goes out as replies in the thread, one per piece, in order', async () => {
  const sent: Array<{ fileToken: string; commentId: string; text: string; topLevel?: boolean }> = [];
  const comments = { reply: async (target: { fileToken: string }, commentId: string, text: string, opts?: { topLevel?: boolean }) => { sent.push({ fileToken: target.fileToken, commentId, text, ...(opts?.topLevel ? { topLevel: true } : {}) }); } };

  const result = await sendDocCommentReply(comments, { target: { fileToken: 'dox_1', fileType: 'docx' }, commentId: 'cmt_1', isWhole: false }, `${'一'.repeat(900)}\n${'二'.repeat(200)}`);

  assert.deepEqual(sent.map((s) => [s.fileToken, s.commentId, s.text.length, s.topLevel]), [['dox_1', 'cmt_1', 900, undefined], ['dox_1', 'cmt_1', 200, undefined]]);
  assert.deepEqual([result.isError, result.sentCount], [undefined, 2]);
});

test('an answer to a whole-document comment is posted at the top level', async () => {
  const sent: Array<{ topLevel?: boolean }> = [];
  const comments = { reply: async (_t: unknown, _c: string, _text: string, opts?: { topLevel?: boolean }) => { sent.push({ topLevel: opts?.topLevel }); } };
  await sendDocCommentReply(comments, { target: { fileToken: 'dox_1', fileType: 'docx' }, commentId: 'cmt_1', isWhole: true }, 'answer');
  assert.deepEqual(sent, [{ topLevel: true }]);
});

test('an answer too long for a handful of comments is cut, and says so', async () => {
  const sent: string[] = [];
  const comments = { reply: async (_t: unknown, _c: string, text: string) => { sent.push(text); } };
  await sendDocCommentReply(comments, { target: { fileToken: 'dox_1', fileType: 'docx' }, commentId: 'cmt_1', isWhole: false }, 'x'.repeat(30_000));
  assert.equal(sent.length, 8);
  assert.ok(sent.every((piece) => piece.length <= 1000));
  assert.match(sent[7]!, /后面的内容没有发出/);
});

test('a reply that fails is reported as an error, with how many pieces went out; nothing is sent for an empty answer', async () => {
  let n = 0;
  const failing = { reply: async () => { if (++n === 2) throw new Error('permission denied for app_secret=abc'); } };
  const result = await sendDocCommentReply(failing, { target: { fileToken: 'dox_1', fileType: 'docx' }, commentId: 'cmt_1', isWhole: false }, 'x'.repeat(2500));
  assert.deepEqual([result.isError, result.sentCount], [true, 1]);
  assert.match(result.errorText ?? '', /permission denied/);

  let called = false;
  const empty = await sendDocCommentReply({ reply: async () => { called = true; } }, { target: { fileToken: 'dox_1', fileType: 'docx' }, commentId: 'cmt_1', isWhole: false }, '  ');
  assert.equal(called, false);
  assert.equal(empty.sentCount, 0);
});
