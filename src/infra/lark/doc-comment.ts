// Ported from codex-lark-plugin v2.22.0: src/doc-comment-api.ts
// Only `splitDocCommentText` is the reference's. The rest was written for this project; what a comment
// turn is given follows the reference's src/doc-comment-inbound.ts.
/**
 * Comments in cloud documents: a comment that mentions the bot becomes a message of a conversation
 * of its own (one per comment thread), and the answer goes back as replies in that thread.
 *
 * Reading and replying go through the comment surface of the channel SDK, which knows the quirks of
 * the comment API (documents inside a wiki, whole-document comments). What is here is what the
 * connector adds: what the agent is told about the comment, and how an answer is cut to fit.
 */
import type { CommentEvent, CommentReply, CommentTarget, FetchedComment } from '@larksuite/channel';
import { DOC_COMMENT_CHAT_TYPE } from '../../domain/session.js';
import { DOC_CHAT_ID_PREFIX } from './identity-session.js';
import type { LarkMessage } from './lark-message.js';
import type { ReplySendResult } from './reply-sender.js';

/** What one comment may hold. */
const COMMENT_MAX_CHARS = 1000;
/** An answer is spread over at most this many comments; a thread is not the place for more. */
const MAX_REPLY_PIECES = 8;
const CUT_NOTE = '\n…（后面的内容没有发出：评论里放不下。）';
/** Limits on what of the comment thread is passed on. */
const TEXT_MAX_BYTES = 8 * 1024;
const EARLIER_REPLIES_MAX = 20;

/** True for the conversation id of a comment thread's document. */
export function isDocCommentChat(chatId: string): boolean {
  return chatId.startsWith(DOC_CHAT_ID_PREFIX);
}

/** What reading a comment needs from outside. */
export interface DocCommentReader {
  comments: {
    resolveTarget(fileToken: string, fileType: string): Promise<CommentTarget | null>;
    fetch(target: CommentTarget, commentId: string): Promise<FetchedComment | null>;
  };
  /** The document's title. May throw. */
  docTitle(target: CommentTarget): Promise<string | undefined>;
  /** The document's text. Only asked for a docx document. May throw. */
  docText(target: CommentTarget): Promise<string | null | undefined>;
  /** Keeps the text where the turn can read it and returns the path. May throw. */
  storeDocText(chatId: string, text: string): Promise<string>;
}

export type DocCommentInbound =
  | { kind: 'message'; message: LarkMessage; target: CommentTarget; /** The reply an acknowledgement goes on. */ ackReplyId?: string }
  /** A file type the comment API does not cover: there is nothing to read and nowhere to answer. */
  | { kind: 'unsupported' }
  /** The comment thread could not be read at all; a note could still be posted to `target`. */
  | { kind: 'unreadable'; target: CommentTarget }
  /** The thread was read, but the reply the event names is not in it (a long thread, or one deleted since). */
  | { kind: 'missing'; target: CommentTarget };

function capUtf8(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let cut = maxBytes;
  while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) cut--;
  return `${buf.subarray(0, cut).toString('utf8')} …[truncated]`;
}

/** The event's time in milliseconds. Some of the fields it is taken from count seconds; one that makes no sense is now. */
function eventTimeMs(timestamp: number): number {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return Date.now();
  return timestamp < 100_000_000_000 ? timestamp * 1000 : timestamp;
}

/** What a reply says: its text and links. Mentions are left out, the bot's own among them. */
function replyText(reply: CommentReply | undefined): string {
  const elements = reply?.content?.elements;
  if (!Array.isArray(elements)) return '';
  return elements.map((element) => element?.text_run?.text ?? element?.docs_link?.url ?? '').join('').trim();
}

/** The replies before the one asked about, nearest first to go when there are too many or they are too long. */
function earlierReplies(replies: CommentReply[], upTo: number): string[] {
  const kept: string[] = [];
  let bytes = 0;
  for (let i = upTo - 1; i >= 0 && kept.length < EARLIER_REPLIES_MAX; i--) {
    const text = replyText(replies[i]);
    if (!text) continue;
    const size = Buffer.byteLength(text, 'utf8');
    if (bytes + size > TEXT_MAX_BYTES) break;
    bytes += size;
    kept.unshift(text);
  }
  return kept;
}

/**
 * Turns a comment event into the message the rest of the connector works with. Whether the event
 * is for this bot and whether its author may use it is the caller's to decide beforehand.
 */
export async function readDocComment(event: CommentEvent, deps: DocCommentReader): Promise<DocCommentInbound> {
  const target = await deps.comments.resolveTarget(event.fileToken, event.fileType);
  if (!target) return { kind: 'unsupported' };

  let fetched: FetchedComment | null;
  try {
    fetched = await deps.comments.fetch(target, event.commentId);
  } catch {
    fetched = null;
  }
  if (!fetched) return { kind: 'unreadable', target };

  // A new comment is its thread's first entry; a later one is found by its id.
  const index = event.replyId ? fetched.replies.findIndex((reply) => reply.reply_id === event.replyId) : 0;
  if (index < 0 || !fetched.replies[index]) return { kind: 'missing', target };
  // Empty when the comment is nothing but the mention (or holds only what is not text, an image say):
  // still a request, about the selected text or the document.
  const body = capUtf8(replyText(fetched.replies[index]), TEXT_MAX_BYTES);

  const docTitle = await deps.docTitle(target).catch(() => undefined);
  let docTextPath: string | undefined;
  let docTextUnavailable: 'unsupported-type' | 'unreadable' | undefined;
  const chatId = `${DOC_CHAT_ID_PREFIX}${event.fileToken}`;
  if (target.fileType !== 'docx') {
    docTextUnavailable = 'unsupported-type';
  } else {
    try {
      const text = await deps.docText(target);
      if (text?.trim()) docTextPath = await deps.storeDocText(chatId, text);
      else docTextUnavailable = 'unreadable';
    } catch {
      docTextUnavailable = 'unreadable';
    }
  }

  const ackReplyId = event.replyId ?? fetched.replies[0]?.reply_id;
  const message: LarkMessage = {
    messageId: event.replyId ?? event.commentId,
    chatId,
    chatType: DOC_COMMENT_CHAT_TYPE,
    senderId: event.operator.openId,
    text: body,
    currentUserText: body,
    messageType: DOC_COMMENT_CHAT_TYPE,
    timestampMs: eventTimeMs(event.timestamp),
    // One comment thread is one conversation: its own agent session and its own stretch of memory.
    threadId: event.commentId,
    sessionThread: event.commentId,
    rawContent: body,
    docComment: {
      fileToken: event.fileToken,
      fileType: event.fileType,
      commentId: event.commentId,
      ...(event.replyId ? { replyId: event.replyId } : {}),
      target: { fileToken: target.fileToken, fileType: target.fileType },
      isWhole: fetched.isWhole,
      ...(body ? {} : { noText: true }),
      ...(docTitle ? { docTitle } : {}),
      ...(fetched.quote ? { selectedText: capUtf8(fetched.quote, TEXT_MAX_BYTES) } : {}),
      earlierReplies: earlierReplies(fetched.replies, index),
      ...(docTextPath ? { docTextPath } : {}),
      ...(docTextUnavailable ? { docTextUnavailable } : {}),
    },
  };
  return { kind: 'message', message, target, ...(ackReplyId ? { ackReplyId } : {}) };
}

/** Cuts an answer into pieces one comment can hold, at a line break or a space where there is one. */
export function splitDocCommentText(content: string, maxLen: number = COMMENT_MAX_CHARS): string[] {
  const pieces: string[] = [];
  let rest = content.trim();
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen + 1);
    let cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf(' '));
    if (cut < Math.floor(maxLen * 0.6)) cut = maxLen;
    const piece = rest.slice(0, cut).trim();
    if (piece) pieces.push(piece);
    rest = rest.slice(cut).trimStart();
  }
  if (rest) pieces.push(rest);
  return pieces;
}

export interface DocCommentDestination {
  target: CommentTarget;
  commentId: string;
  /** A comment on the whole document has no thread: the answer is a new comment beside it. */
  isWhole: boolean;
}

/** Posts an answer under a comment. Never throws: a failure comes back as an error result. */
export async function sendDocCommentReply(
  comments: { reply(target: CommentTarget, commentId: string, text: string, opts?: { topLevel?: boolean }): Promise<void> },
  to: DocCommentDestination,
  text: string,
): Promise<ReplySendResult> {
  let pieces = splitDocCommentText(text);
  if (pieces.length > MAX_REPLY_PIECES) {
    pieces = pieces.slice(0, MAX_REPLY_PIECES);
    const last = pieces[MAX_REPLY_PIECES - 1]!;
    pieces[MAX_REPLY_PIECES - 1] = `${last.slice(0, COMMENT_MAX_CHARS - CUT_NOTE.length)}${CUT_NOTE}`;
  }
  let sent = 0;
  try {
    for (const piece of pieces) {
      await comments.reply(to.target, to.commentId, piece, to.isWhole ? { topLevel: true } : undefined);
      sent += 1;
    }
  } catch (err) {
    const errorText = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    return { sentCount: sent, statusText: `comment reply failed after ${sent} of ${pieces.length}`, isError: true, errorText };
  }
  return { sentCount: sent, statusText: sent ? `replied in the comment thread (${sent})` : 'nothing to send' };
}
