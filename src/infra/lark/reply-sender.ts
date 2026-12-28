// Ported from codex-lark-plugin v2.22.0: src/reply-sender.ts
import * as Lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { appConfig } from '../../config.js';
import type { BotMessageTracker, LatestMessageTracker, TrackedBotMessageQuotedContext } from './message-trackers.js';
import { buildCards, shouldUseCard, withImagesNamed, type CardActionButton, type CardImages } from './feishu-card.js';
import {
  revokeAckReactionWithTransport,
  revokeAllAckReactionsWithTransport,
  type AckReactionTracker,
} from './ack-reactions.js';
import type { TurnObligationTracker } from './turn-obligation.js';
import { logSafeError } from './safe-log.js';
import { isFeishuOpenMessageId, resolveReplyRouting } from './reply-routing-policy.js';
import {
  createOpenApiLarkTransport,
} from './lark-transport.js';
import type { LarkTransport, LarkTransportInput, LarkTransportSendResult } from './lark-transport-contracts.js';
import type { FeishuRetryOptions } from './feishu-retry.js';
import {
  fetchedMessageContentText,
  isPlaceholderCardText,
} from './message-content.js';
import {
  getFeishuApiCode,
  isFeishuTimeoutError,
  isFeishuWithdrawnMessageError,
} from './feishu-retry.js';
import { resolveOutboundMentions } from './outbound-mentions.js';

/** Joins the caller's footer with the runtime footer; when both are present they are joined with ` · `. */
export function mergeFooter(footer?: string, runtimeFooter?: string): string | undefined {
  const business = footer?.trim();
  const runtime = runtimeFooter?.trim();
  if (business && runtime) return `${business} · ${runtime}`;
  return business || runtime || undefined;
}

function wrapFeishuApiError(err: any): Error | null {
  const apiError = err?.response?.data ?? err?.data;
  if (!apiError?.code || !apiError?.msg) return null;
  const wrapped = new Error(`Feishu API [${apiError.code}]: ${apiError.msg}`);
  (wrapped as Error & { response?: unknown }).response = err?.response;
  (wrapped as Error & { data?: unknown }).data = apiError;
  (wrapped as Error & { cause?: unknown }).cause = err;
  if (!isFeishuWithdrawnMessageError(wrapped)) {
    console.error(`[reply-sender] Feishu API error [${apiError.code}]: ${apiError.msg}`);
  }
  return wrapped;
}

export interface ReplyRequest {
  chat_id: string;
  text: string;
  card?: string;
  reply_to?: string;
  thread_id?: string;
  format?: 'text' | 'card';
  footer?: string;
  cardActions?: CardActionButton[];
  runtimeFooter?: string;
  files?: Array<{ path: string; type: 'image' | 'file' }>;
  richParts?: ReplyRichPart[];
  /**
   * Added for lark-connector: the local images `text` names as `![alt](target)`, by what is written as
   * the target. One with a `path` (a file already checked and ready to upload) is shown in the card at
   * that place; one without could not be sent and leaves a note there. The answer then goes as a card.
   */
  inlineImages?: ReplyInlineImage[];
  /** Stable outbox key used to derive deterministic Feishu UUIDs per emitted chunk. */
  idempotencyKey?: string;
  /**
   * Added for lark-connector: the parts of this reply that Feishu has confirmed, by the id each was sent
   * with. A caller that sends the same reply again after a failure hands in the same map: what is in it is
   * not sent again, however much later the repeat comes — Feishu itself drops a repeat for an hour only.
   */
  delivered?: Map<string, LarkTransportSendResult>;
  rawMessage?: { msgType: string; content: string };
  retry?: FeishuRetryOptions;
  /** Suppress conversational reply inference for scheduled/broadcast delivery. */
  routing?: 'auto' | 'standalone';
}

export type ReplyRichPart =
  | { type: 'text'; text: string }
  | { type: 'image'; path: string; alt?: string };

export interface ReplyInlineImage {
  target: string;
  path?: string;
}

export interface ReplySenderDeps {
  client: Lark.Client;
  transport?: LarkTransport;
  /**
   * Called once per reply, after the first message of the reply was delivered,
   * with the full reply text. Stands in for the reference project's
   * conversation-buffer recording; any length cap is the callback's business.
   */
  onBotReply?: (chatId: string, threadId: string | undefined, text: string) => void;
  ackReactions?: AckReactionTracker;
  botMessageTracker?: BotMessageTracker;
  latestMessageTracker?: LatestMessageTracker;
  turnObligations?: TurnObligationTracker;
}

export interface ReplySendResult {
  sentCount: number;
  statusText: string;
  fileSentCount?: number;
  richDeliveryMode?: 'rich_post' | 'split';
  isError?: boolean;
  errorText?: string;
  skippedReason?: 'withdrawn_message';
  messageIds?: string[];
}

type UploadedRichPart =
  | { type: 'text'; text: string }
  | { type: 'image'; imageKey: string; alt?: string };

function summarizeRichParts(parts: ReplyRichPart[]): string {
  const text = parts
    .map((part) => part.type === 'text' ? part.text : part.alt ? `[image: ${part.alt}]` : '[image]')
    .join('')
    .trim();
  return text || '[rich message]';
}

function buildPostContent(parts: UploadedRichPart[]): object {
  const content: Array<Array<Record<string, string>>> = [];
  let line: Array<Record<string, string>> = [];

  function flushLine() {
    if (line.length > 0) {
      content.push(line);
      line = [];
    }
  }

  for (const part of parts) {
    if (part.type === 'image') {
      flushLine();
      content.push([{ tag: 'img', image_key: part.imageKey }]);
      continue;
    }

    const lines = part.text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) flushLine();
      if (lines[i]) {
        line.push({ tag: 'text', text: lines[i] });
      }
    }
  }
  flushLine();

  return {
    zh_cn: {
      title: '',
      content: content.length > 0 ? content : [[{ tag: 'text', text: '' }]],
    },
  };
}

function messageFromError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export async function sendFeishuReply(
  deps: ReplySenderDeps,
  request: ReplyRequest,
): Promise<ReplySendResult> {
  const {
    chat_id,
    text,
    card,
    reply_to,
    thread_id,
    format,
    footer,
    cardActions,
    runtimeFooter,
    files,
    richParts,
    inlineImages,
    idempotencyKey,
    rawMessage,
    retry,
    routing = 'auto',
  } = request;
  const {
    client,
    onBotReply,
    ackReactions,
    botMessageTracker,
    latestMessageTracker,
    turnObligations,
  } = deps;
  const transport = deps.transport ?? createOpenApiLarkTransport(client, {
    outboundMessageContextCache: botMessageTracker,
  });

  const route = resolveReplyRouting({
    chatId: chat_id,
    threadId: thread_id,
    replyTo: reply_to,
    ...(routing === 'auto' ? { turnObligations, latestMessageTracker } : {}),
  });
  if (!route.ok) return route.result;
  const { effectiveReplyTo, shouldStayInThread } = route;

  /**
   * Added for lark-connector: the messages of this thread a reply can hang on besides `target`, best
   * first: the message the thread started from, then what the bot last said in it. Null outside a
   * thread. A conversation that goes by a message id is a chain of quote-replies, not a thread:
   * hanging an answer "in the thread" of its first message would open one there and hide the answer.
   */
  function otherThreadMessages(target: string): string[] | null {
    if (!thread_id || isFeishuOpenMessageId(thread_id)) return null;
    const root = latestMessageTracker?.threadRoot?.(chat_id, thread_id);
    const own = botMessageTracker?.latestInThread?.(chat_id, thread_id) ?? [];
    return [...new Set([root, ...own])].filter((id): id is string => !!id && id !== target && isFeishuOpenMessageId(id));
  }

  /** Added for lark-connector: what was meant for the thread and had to go to the chat. */
  const outsideThread = new Set<string>();

  // Thread-aware routing: follow-up messages (text chunks 2..N, card 2..N,
  // attachments) must stay in the same thread as the first reply.
  async function sendTransportMessage(args: {
    input: LarkTransportInput;
    replyTo?: string;
    replyInThread?: boolean;
  }) {
    const uuid = idempotencyKey
      ? createHash('sha256').update(`${idempotencyKey}:${sendOrdinal++}`).digest('hex').slice(0, 32)
      : undefined;
    // Added for lark-connector: where else in the thread the message can hang when its target is gone.
    const threadAnchors = args.replyTo ? otherThreadMessages(args.replyTo) : null;
    const before = uuid ? request.delivered?.get(uuid) : undefined;
    const sent = before ?? await transport.sendMessage({
      chatId: chat_id,
      input: args.input,
      ...(args.replyTo ? { replyTo: args.replyTo } : {}),
      ...(args.replyInThread ? { replyInThread: true } : {}),
      ...(threadAnchors ? { threadAnchors, threadId: thread_id } : {}),
      ...(uuid ? { uuid } : {}),
      ...(retry ? { retry } : {}),
    });
    if (uuid && sent?.messageId) request.delivered?.set(uuid, sent);
    if (sent?.outsideThread && sent.messageId) outsideThread.add(sent.messageId);
    return sent;
  }

  async function sendFollowup(input: LarkTransportInput): Promise<any> {
    return sendTransportMessage({
      input,
      ...(shouldStayInThread ? { replyTo: effectiveReplyTo!, replyInThread: true } : {}),
    });
  }

  function trackBotMessage(
    messageId: string | undefined,
    quotedContext?: TrackedBotMessageQuotedContext,
  ): void {
    if (messageId) {
      deliveredMessageIds.push(messageId);
      // What landed in the chat is not part of the thread: nothing is to be hung on it there later.
      botMessageTracker?.add(messageId, { chatId: chat_id, threadId: outsideThread.has(messageId) ? undefined : thread_id, quotedContext });
    }
  }

  // Helper: notify onBotReply + revoke ack (shared by card & normal paths).
  let satisfactionRecorded = false;
  function recordAndRevokeAck(replyText: string, _messageId?: string) {
    if (satisfactionRecorded) return;
    satisfactionRecorded = true;

    onBotReply?.(chat_id, thread_id, replyText);

    if (routing === 'standalone') return;

    if (effectiveReplyTo) {
      turnObligations?.markSatisfied(effectiveReplyTo, 'reply');
      revokeAckReactionWithTransport(transport, ackReactions, effectiveReplyTo, 'reply');
    } else {
      revokeAllAckReactionsWithTransport(transport, ackReactions, 'reply.bulk');
    }
  }

  let deliveredCount = 0;
  function skipWithdrawnReply(err: unknown): ReplySendResult {
    const code = getFeishuApiCode(err);
    const target = effectiveReplyTo ?? '(none)';
    const reason = 'Target Feishu message was withdrawn before reply delivery.';
    console.error(
      `[reply-sender] Skipping reply because target message ${target} was withdrawn; code=${code ?? 'unknown'}`,
    );
    if (effectiveReplyTo) {
      turnObligations?.markDeferred(effectiveReplyTo, 'delivery_skip', 'LARK_NO_REPLY', reason);
      revokeAckReactionWithTransport(transport, ackReactions, effectiveReplyTo, 'reply.withdrawn');
    } else {
      revokeAllAckReactionsWithTransport(transport, ackReactions, 'reply.withdrawn.bulk');
    }
    return {
      sentCount: deliveredCount,
      statusText: `Skipped reply because target message ${target} was withdrawn.`,
      skippedReason: 'withdrawn_message',
    };
  }

  function handleSendFailure(err: any): ReplySendResult | null {
    const wrapped = wrapFeishuApiError(err);
    const candidate = wrapped ?? err;
    if (isFeishuWithdrawnMessageError(candidate)) {
      return skipWithdrawnReply(candidate);
    }
    if (wrapped) throw wrapped;
    return null;
  }

  function normalizeSendFailure(err: any): { skipped?: ReplySendResult; error: any } {
    const wrapped = wrapFeishuApiError(err);
    const candidate = wrapped ?? err;
    if (isFeishuWithdrawnMessageError(candidate)) {
      return { skipped: skipWithdrawnReply(candidate), error: candidate };
    }
    return { error: candidate };
  }

  let sentCount = 0;
  let fileSentCount = 0;
  let sendOrdinal = 0;
  const deliveredMessageIds: string[] = [];

  async function sendRichPartsAsSplit(parts: ReplyRichPart[], replyText: string): Promise<ReplySendResult> {
    let deliveredAny = false;
    try {
      for (const part of parts) {
        if (part.type === 'text') {
          if (!part.text) continue;
          const chunks = chunkText(part.text, appConfig.textChunkLimit);
          for (const chunk of chunks) {
            const replyTo = effectiveReplyTo && (!deliveredAny || shouldStayInThread) ? effectiveReplyTo : undefined;
            const resp = await sendTransportMessage({
              input: { text: chunk },
              ...(replyTo ? { replyTo } : {}),
              ...(shouldStayInThread && deliveredAny ? { replyInThread: true } : {}),
            });
            trackBotMessage(resp?.messageId);
            sentCount++;
            deliveredCount++;
            deliveredAny = true;
            recordAndRevokeAck(replyText, resp?.messageId);
          }
          continue;
        }

        const fileData = await fs.readFile(part.path);
        const imageKey = await transport.uploadImage(fileData);
        if (!imageKey) throw new Error(`Image upload returned no image_key for ${part.path}`);
        const resp = await sendTransportMessage({
          input: { imageKey },
          ...(shouldStayInThread ? { replyTo: effectiveReplyTo!, replyInThread: true } : {}),
        });
        trackBotMessage(resp?.messageId);
        sentCount++;
        deliveredCount++;
        fileSentCount++;
        deliveredAny = true;
        recordAndRevokeAck(replyText, resp?.messageId);
      }
    } catch (err) {
      const failure = normalizeSendFailure(err);
      if (failure.skipped) return failure.skipped;
      if (isFeishuTimeoutError(failure.error)) throw failure.error;
      logSafeError('[reply-sender] rich split delivery failed:', failure.error);
      return {
        sentCount,
        statusText: `Failed during rich split delivery after ${sentCount} message(s)`,
        fileSentCount,
        richDeliveryMode: 'split',
        isError: true,
        errorText: messageFromError(failure.error),
        ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
      };
    }

    if (sentCount > 0) recordAndRevokeAck(replyText);
    return {
      sentCount,
      statusText: `Sent ${sentCount} split message(s)`,
      fileSentCount,
      richDeliveryMode: 'split',
      ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
    };
  }

  if (richParts?.length) {
    const replyText = summarizeRichParts(richParts);
    const imageCount = richParts.filter((part) => part.type === 'image').length;
    const hasText = richParts.some((part) => part.type === 'text' && part.text.trim());
    const hasImage = imageCount > 0;
    if (!hasText || !hasImage) {
      return sendRichPartsAsSplit(richParts, replyText);
    }

    try {
      const uploadedParts: UploadedRichPart[] = [];
      for (const part of richParts) {
        if (part.type === 'text') {
          uploadedParts.push(part);
          continue;
        }
        const fileData = await fs.readFile(part.path);
        const imageKey = await transport.uploadImage(fileData);
        if (!imageKey) throw new Error(`Image upload returned no image_key for ${part.path}`);
        uploadedParts.push({ type: 'image', imageKey, alt: part.alt });
      }
      const postContent = buildPostContent(uploadedParts);
      const resp = await sendTransportMessage({
        input: { raw: { msgType: 'post', content: JSON.stringify(postContent) } },
        ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
      });
      trackBotMessage(resp?.messageId);
      sentCount = 1;
      deliveredCount++;
      fileSentCount = imageCount;
      recordAndRevokeAck(replyText, resp?.messageId);
      recordAndRevokeAck(replyText);
      return {
        sentCount,
        statusText: 'Sent 1 rich post message',
        fileSentCount,
        richDeliveryMode: 'rich_post',
        ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
      };
    } catch (err) {
      const failure = normalizeSendFailure(err);
      if (failure.skipped) return failure.skipped;
      if (isFeishuTimeoutError(failure.error)) throw failure.error;
      console.error(
        '[reply-sender] rich post delivery failed; falling back to ordered split:',
        messageFromError(failure.error),
      );
      sentCount = 0;
      fileSentCount = 0;
      return sendRichPartsAsSplit(richParts, replyText);
    }
  }

  if (rawMessage) {
    const response = await sendTransportMessage({
      input: { raw: rawMessage },
      ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
      ...(effectiveReplyTo && shouldStayInThread ? { replyInThread: true } : {}),
    });
    trackBotMessage(response.messageId);
    deliveredCount++;
    recordAndRevokeAck(text || '[message]', response.messageId);
    return {
      sentCount: 1,
      statusText: 'Sent 1 raw message',
      ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
    };
  }

  // Raw card JSON path — bypass buildCards entirely.
  if (card) {
    let cardObj: object;
    try {
      cardObj = JSON.parse(card);
    } catch {
      return {
        sentCount: 0,
        statusText: 'Invalid card JSON',
        isError: true,
        errorText: 'Invalid card JSON',
      };
    }
    const content = JSON.stringify(cardObj);
    const quotedContext = createQuotedContextFromCardContent(content, text);
    try {
      const resp = await sendTransportMessage({
        input: { card: cardObj },
        ...(effectiveReplyTo ? { replyTo: effectiveReplyTo } : {}),
      });
      trackBotMessage(resp?.messageId, quotedContext);
      deliveredCount++;
      recordAndRevokeAck(text || '[card]', resp?.messageId);
    } catch (err: any) {
      const skipped = handleSendFailure(err);
      if (skipped) return skipped;
      throw err;
    }

    recordAndRevokeAck(text || '[card]');

    return {
      sentCount: 1,
      statusText: 'Sent 1 card message',
      ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
    };
  }

  // Short/simple replies stay as copyable text. Rich Markdown that Feishu text
  // messages cannot render well is upgraded to Schema 2.0 cards unless the
  // caller explicitly forces format="text".
  // Added for lark-connector: images written in the answer are uploaded first, so the card can show them in place.
  const cardImages = new Map<string, string | null>();
  if (format !== 'text') {
    for (const image of inlineImages ?? []) {
      if (cardImages.has(image.target)) continue;
      let imageKey: string | null = null;
      if (image.path) {
        try {
          imageKey = (await transport.uploadImage(await fs.readFile(image.path))) || null;
        } catch (err) {
          logSafeError('[reply-sender] Failed to upload an image written in the answer:', err);
        }
      }
      cardImages.set(image.target, imageKey);
    }
  }
  const uploadedImageKeys = [...cardImages.values()].filter((key): key is string => key !== null);
  const useCard = format === 'card' || (format !== 'text' && (cardImages.size > 0 || shouldUseCard(text)));
  const renderedMentions = await resolveOutboundMentions(transport, chat_id, text);
  const outboundText = renderedMentions.text;
  const outboundCardMarkdown = renderedMentions.cardMarkdown;

  async function sendTextChunks(content = outboundText): Promise<number | ReplySendResult> {
    if (!content) return 0;
    const chunks = chunkText(content, appConfig.textChunkLimit);
    for (let i = 0; i < chunks.length; i++) {
      try {
        const replyTo = effectiveReplyTo && (i === 0 || shouldStayInThread) ? effectiveReplyTo : undefined;
        const resp = await sendTransportMessage({
          input: { text: chunks[i] },
          ...(replyTo ? { replyTo } : {}),
          ...(shouldStayInThread && i > 0 ? { replyInThread: true } : {}),
        });
        trackBotMessage(resp?.messageId);
        deliveredCount++;
        recordAndRevokeAck(text, resp?.messageId);
      } catch (err: any) {
        const skipped = handleSendFailure(err);
        if (skipped) return skipped;
        console.error(
          `[reply-sender] send message failed:`,
          err?.message ?? String(err)
        );
        throw err;
      }
    }
    return chunks.length;
  }

  if (useCard) {
    const deliveredBeforeCard = deliveredCount;
    const mergedFooter = mergeFooter(footer, runtimeFooter);
    try {
      const cards = buildCards(outboundCardMarkdown, {
        footer: mergedFooter,
        actions: cardActions,
        ...(cardImages.size > 0 ? { images: cardImages as CardImages } : {}),
      });
      sentCount = cards.length;
      for (let i = 0; i < cards.length; i++) {
        const replyTo = effectiveReplyTo && (i === 0 || shouldStayInThread) ? effectiveReplyTo : undefined;
        const resp = await sendTransportMessage({
          input: { card: cards[i] },
          ...(replyTo ? { replyTo } : {}),
          ...(shouldStayInThread && i > 0 ? { replyInThread: true } : {}),
        });
        trackBotMessage(
          resp?.messageId,
          createQuotedContextFromCardContent(JSON.stringify(cards[i]), text),
        );
        deliveredCount++;
        recordAndRevokeAck(text, resp?.messageId);
      }
    } catch (err: any) {
      const failure = normalizeSendFailure(err);
      if (failure.skipped) return failure.skipped;
      if (isFeishuTimeoutError(failure.error)) throw failure.error;
      if (deliveredCount === deliveredBeforeCard) {
        console.error(
          `[reply-sender] generated card build/delivery failed; falling back to text:`,
          failure.error?.message ?? String(failure.error),
        );
        // The pictures cannot be shown in text: each is named by its caption where it was written, not by its path on this machine.
        const fallbackText = [cardImages.size > 0 ? withImagesNamed(outboundText, cardImages) : outboundText, mergedFooter].filter(Boolean).join('\n\n');
        const textResult = await sendTextChunks(fallbackText);
        if (typeof textResult !== 'number') return textResult;
        sentCount = textResult;
        // The text went out without its pictures: they follow as messages of their own.
        for (const imageKey of uploadedImageKeys) {
          try {
            const sent = await sendFollowup({ imageKey });
            trackBotMessage(sent?.messageId);
            sentCount++;
            deliveredCount++;
          } catch (err) {
            logSafeError('[reply-sender] Failed to send an image after falling back to text:', err);
          }
        }
      } else {
        console.error(
          `[reply-sender] send card failed after partial delivery:`,
          failure.error?.message ?? String(failure.error),
        );
        return {
          sentCount: deliveredCount,
          statusText: `Partially sent ${deliveredCount} card message(s)`,
          isError: true,
          errorText: failure.error?.message ?? String(failure.error),
          ...(deliveredMessageIds.length > 0
            ? { messageIds: [...deliveredMessageIds] }
            : {}),
        };
      }
    }
  } else {
    const textResult = await sendTextChunks();
    if (typeof textResult !== 'number') return textResult;
    sentCount = textResult;
  }

  // Upload and send attachments if any.
  if (files?.length) {
    for (const file of files) {
      try {
        const fileData = await fs.readFile(file.path);
        if (file.type === 'image') {
          const imageKey = await transport.uploadImage(fileData);
          if (imageKey) {
            const sent = await sendFollowup({ imageKey });
            trackBotMessage((sent as any)?.messageId);
            sentCount++;
            deliveredCount++;
            fileSentCount++;
            recordAndRevokeAck(text || '[image]', (sent as any)?.messageId);
          }
        } else {
          const fileName = path.basename(file.path);
          const fileKey = await transport.uploadFile(fileData, fileName);
          if (fileKey) {
            const sent = await sendFollowup({ fileKey, fileName });
            trackBotMessage((sent as any)?.messageId);
            sentCount++;
            deliveredCount++;
            fileSentCount++;
            recordAndRevokeAck(text || '[file]', (sent as any)?.messageId);
          }
        }
      } catch (err) {
        logSafeError(`[reply-sender] Failed to upload file ${file.path}:`, err);
      }
    }
  }

  recordAndRevokeAck(text);

  return {
    sentCount,
    statusText: `Sent ${sentCount} message(s)`,
    fileSentCount,
    ...(deliveredMessageIds.length > 0 ? { messageIds: [...deliveredMessageIds] } : {}),
  };
}

/**
 * Split long text into chunks, respecting paragraph/line/word boundaries.
 */
export function chunkText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= limit) {
      chunks.push(remaining);
      break;
    }

    let splitAt = -1;

    // Try to split at paragraph boundary.
    const paraIdx = remaining.lastIndexOf('\n\n', limit);
    if (paraIdx > limit * 0.3) {
      splitAt = paraIdx + 2;
    }

    // Try newline.
    if (splitAt === -1) {
      const nlIdx = remaining.lastIndexOf('\n', limit);
      if (nlIdx > limit * 0.3) {
        splitAt = nlIdx + 1;
      }
    }

    // Try space.
    if (splitAt === -1) {
      const spIdx = remaining.lastIndexOf(' ', limit);
      if (spIdx > limit * 0.3) {
        splitAt = spIdx + 1;
      }
    }

    // Hard split.
    if (splitAt === -1) {
      splitAt = limit;
    }

    chunks.push(remaining.slice(0, splitAt));
    remaining = remaining.slice(splitAt);
  }

  return chunks;
}

function createQuotedContextFromCardContent(
  content: string,
  fallbackText: string | undefined,
): TrackedBotMessageQuotedContext {
  const extracted = fetchedMessageContentText(content, 'interactive');
  const fallback = fallbackText?.trim();
  const hasUnlabeledNativeMention = /<at\b[^>]*>\s*<\/at>/i.test(content);
  const shouldUseFallback = Boolean(hasUnlabeledNativeMention && fallback)
    || isPlaceholderCardText(extracted, 'interactive');
  const text = shouldUseFallback
    ? (fallback || content)
    : extracted;
  return {
    text: capUtf8Text(text, 12_000),
    msgType: 'interactive',
  };
}

function capUtf8Text(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return `${buf.subarray(0, cut).toString('utf8')} ...[truncated]`;
}
