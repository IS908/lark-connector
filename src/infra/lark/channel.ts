// Ported from codex-lark-plugin v2.22.0: src/channel.ts
import * as Lark from '@larksuiteoapi/node-sdk';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  CardActionEvent,
  CommentEvent,
  CommentTarget,
  LarkChannel as SdkLarkChannel,
  NormalizedMessage,
  ReactionEvent,
} from '@larksuite/channel';
import { appConfig } from '../../config.js';
import { chatDirName } from '../../domain/chat-files.js';
import { accessControlStore } from './runtime-access-control.js';
import { MessageQueue } from './queue.js';
import type { IdentitySession } from './identity-session.js';
import { TERMINAL_CHAT_ID } from './identity-session.js';
import { debugLog } from './debug-log.js';
import { feishuApiCall } from './feishu-retry.js';
import { BoundedCache } from './resource-governance.js';
import { AckReactionTracker } from './ack-reactions.js';
import {
  createOpenApiLarkTransport,
  createSdkLarkTransport,
} from './lark-transport.js';
import type { LarkTransport, SdkLarkTransportChannel } from './lark-transport-contracts.js';
import { logSafeError, redactForLog } from './safe-log.js';
import type { ReplySendResult } from './reply-sender.js';
import { processSdkMessage } from './sdk-channel-parity.js';
import {
  type ReactionRouteDecision,
  routeReactionEvent,
  sdkReactionRouteEvent,
} from './reaction-router.js';
import { DisplayNameResolver, generateUserAlias } from './display-name-resolver.js';
import { readDocComment, sendDocCommentReply, type DocCommentDestination } from './doc-comment.js';
import { acknowledgeInboundMessage, prepareInboundTurn } from './inbound-turn-pipeline.js';
import type {
  CardActionHandler,
  ControlMessageHandler,
  LarkMessage,
  MessageHandler,
} from './lark-message.js';
import { BotMessageTracker, LatestMessageTracker } from './message-trackers.js';

export { resolveMentionPlaceholders } from './message-content.js';

/**
 * Build a Lark SDK logger that routes every level to stderr. The SDK's default
 * logger writes to stdout via `console.log`, which would corrupt MCP JSON-RPC
 * framing on the stdio transport. Every Lark Client construction MUST include
 * this logger — enforced statically by
 * `scripts/check-sdk-loggers.ts`.
 *
 * Levels implemented: info / warn / error / debug / trace — the canonical
 * Lark SDK set. If a future SDK version introduces a new level (e.g.
 * verbose, fatal), this factory will need to be extended; otherwise the
 * SDK would throw a TypeError on the missing method.
 */
// Changed for lark-connector: every level goes through the removal of credentials, not only errors; exported for its test.
export function makeSdkLogger(prefix: string) {
  const safe = (args: any[]): unknown[] => args.map((arg) => redactForLog(arg));
  return {
    info: (...args: any[]) => console.error(`[${prefix}]`, ...safe(args)),
    warn: (...args: any[]) => console.error(`[${prefix}][warn]`, ...safe(args)),
    error: (...args: any[]) => console.error(`[${prefix}][error]`, ...safe(args)),
    debug: (...args: any[]) => console.error(`[${prefix}][debug]`, ...safe(args)),
    trace: (...args: any[]) => console.error(`[${prefix}][trace]`, ...safe(args)),
  };
}

/**
 * Whitelist check with OR semantics:
 * - Neither list configured → allow all
 * - Only user list → gate on user only
 * - Only chat list → gate on chat only
 * - Both lists → allow when user OR chat matches (either list whitelists the message)
 */
function passesWhitelist(senderId: string, chatId: string): boolean {
  return accessControlStore.allowsMessage(senderId, chatId);
}

function docCommentThreadKey(chatId: string, commentId: string): string {
  return `${chatId}\u0000${commentId}`;
}

const SDK_COMMENT_CONTEXT_CAP_BYTES = 8 * 1024;
/** How much of a document's text is kept for a comment turn. */
const DOC_TEXT_MAX_BYTES = 2 * 1024 * 1024;
/** How many comment threads the channel remembers where to answer. */
const DOC_COMMENT_THREADS = 1000;
const DOC_COMMENT_UNREADABLE_NOTE = '读不到这条评论的内容，没有办法回答。可能是应用还没有读取评论的权限，请联系机器人的管理员。';
const DOC_COMMENT_MISSING_NOTE = '在这条评论串里没有找到刚才那条评论（评论串很长，或者它已经被删除），没有办法回答。请再 @ 我一次。';

type SdkCommentSurface = SdkLarkChannel['comments'];

function capUtf8Text(s: string | undefined, maxBytes: number): string | undefined {
  if (s === undefined) return undefined;
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  let cut = maxBytes;
  while (cut > 0 && (buf[cut] & 0xc0) === 0x80) cut--;
  return `${buf.subarray(0, cut).toString('utf8')} ...[truncated]`;
}

/**
 * Optional hooks that stand in for the reference project's conversation buffer
 * and memory enrichment. Both are skipped when not provided.
 */
export interface LarkChannelHooks {
  /** Called once per non-control user message, where the reference recorded the turn in its conversation buffer. */
  onUserMessageRecorded?: (message: LarkMessage) => void;
  /** Called after recording; the returned message is what the message handler receives. */
  enrichMessage?: (message: LarkMessage) => Promise<LarkMessage>;
  /**
   * Called for every accepted message before it is acknowledged, downloaded or queued.
   * Returning true consumes the message; `resume` is the rest of the way (acknowledge, download, queue)
   * for a hook that consumes a message now and sends it on later. This is how in-chat commands such as /stop are
   * handled at once instead of waiting behind the turn they are meant to control.
   */
  interceptBeforeQueue?: (message: LarkMessage, resume: () => Promise<void>) => Promise<boolean>;
  /**
   * Called first for every accepted message. Returns the conversation the message belongs to when that
   * is not the chat's own or its topic's: a reply under a scheduled task's report.
   */
  resolveSessionThread?: (message: LarkMessage) => Promise<string | undefined>;
}

export class LarkChannel {
  private client: Lark.Client;
  private nameCache = new BoundedCache<string, string>(appConfig.nameCacheSize); // open_id/chat_id → display name
  private displayNameResolver: DisplayNameResolver;
  private chatTypeCache = new BoundedCache<string, 'p2p' | 'group'>(appConfig.chatTypeCacheSize); // chatId → type (populated from inbound events)
  private botOpenId: string = '';
  private queue = new MessageQueue({ handlerTimeoutMs: appConfig.queueHandlerTimeoutMs });
  private messageHandler: MessageHandler | null = null;
  private controlMessageHandler: ControlMessageHandler | null = null;
  private cardActionHandler: CardActionHandler | null = null;
  private identitySession: IdentitySession | null = null;
  private ackReactions = new AckReactionTracker();
  private botMessageTracker = new BotMessageTracker(appConfig.botMessageTrackerSize);
  private latestMessageTracker = new LatestMessageTracker(10 * 60 * 1000, appConfig.latestMessageTrackerSize);
  private larkTransport: LarkTransport;
  private larkTransportRawClient: Lark.Client;
  private larkTransportRuntime: 'openapi' | 'sdk' = 'openapi';
  private readonly hooks: LarkChannelHooks;
  /** The comment surface of the SDK channel that last delivered a comment, and where each thread it brought is answered. */
  private docComments: SdkCommentSurface | null = null;
  private docCommentThreads = new BoundedCache<string, DocCommentDestination>(DOC_COMMENT_THREADS);

  constructor(hooks: LarkChannelHooks = {}) {
    this.hooks = hooks;
    this.client = new Lark.Client({
      appId: appConfig.appId,
      appSecret: appConfig.appSecret,
      appType: Lark.AppType.SelfBuild,
      domain: Lark.Domain.Feishu,
      logger: makeSdkLogger('lark-sdk'),
    });
    this.displayNameResolver = new DisplayNameResolver({
      cache: this.nameCache,
      client: () => this.client as any,
    });
    this.larkTransport = createOpenApiLarkTransport(this.client, {
      outboundMessageContextCache: this.botMessageTracker,
    });
    this.larkTransportRawClient = this.client;
  }

  setMessageHandler(handler: MessageHandler): void {
    this.messageHandler = handler;
  }

  setControlMessageHandler(handler: ControlMessageHandler): void {
    this.controlMessageHandler = handler;
  }

  setCardActionHandler(handler: CardActionHandler): void {
    this.cardActionHandler = handler;
  }

  setIdentitySession(session: IdentitySession): void {
    this.identitySession = session;
  }

  /**
   * Returns true if the given chat_id should be treated as a private
   * (caller-only visible) chat for rendering-visibility purposes.
   *
   * - Real p2p chats: inferred from inbound event chat_type, cached.
   * - Terminal sentinel: treated as private (the operator is the sole viewer).
   * - Unknown chat_ids: default to false (treat as group) to bias the filter
   *   toward less exposure when we have no signal.
   */
  isPrivateChat(chatId: string): boolean {
    if (chatId === TERMINAL_CHAT_ID) return true;
    return this.chatTypeCache.get(chatId) === 'p2p';
  }

  getClient(): Lark.Client {
    return this.client;
  }

  getLarkTransport(): LarkTransport {
    this.ensureOpenApiTransportCurrent();
    return this.larkTransport;
  }

  setSdkTransportChannel(sdkChannel: SdkLarkTransportChannel): void {
    this.larkTransport = createSdkLarkTransport(sdkChannel, this.client, {
      outboundMessageContextCache: this.botMessageTracker,
    });
    this.larkTransportRawClient = this.client;
    this.larkTransportRuntime = 'sdk';
  }

  private ensureOpenApiTransportCurrent(): void {
    if (this.larkTransportRuntime !== 'openapi') return;
    if (this.larkTransportRawClient === this.client) return;
    this.larkTransport = createOpenApiLarkTransport(this.client, {
      outboundMessageContextCache: this.botMessageTracker,
    });
    this.larkTransportRawClient = this.client;
  }

  getAckReactions(): AckReactionTracker {
    return this.ackReactions;
  }

  getBotMessageTracker(): BotMessageTracker {
    return this.botMessageTracker;
  }

  getLatestMessageTracker(): LatestMessageTracker {
    return this.latestMessageTracker;
  }

  private inboundTurnDeps() {
    return {
      latestMessageTracker: this.latestMessageTracker,
      ackReactions: this.ackReactions,
      larkTransport: this.larkTransport,
      chatTypeCache: this.chatTypeCache,
      botMessageTracker: this.botMessageTracker,
    };
  }

  isIdle(): boolean {
    return this.queue.isIdle();
  }

  /** Puts the "working on it" reaction on a message that did not get one when it arrived. */
  acknowledge(message: LarkMessage): void {
    acknowledgeInboundMessage(message, this.inboundTurnDeps());
  }

  async handleSdkMessageEvent(
    sdkMessage: NormalizedMessage,
    sdkChannel?: Pick<SdkLarkChannel, 'downloadResource' | 'fetchMessage' | 'addReaction'>,
  ): Promise<void> {
    const result = await processSdkMessage(sdkMessage, {
      accessControl: accessControlStore,
      botOpenId: this.botOpenId,
      handleMessage: async (message) => {
        const sessionThread = await this.hooks.resolveSessionThread?.(message).catch(() => undefined);
        if (sessionThread) message.sessionThread = sessionThread;
        // The rest of the way for a message that is not consumed. The hook may also call it later itself,
        // for a message it first has to act on (a switch of agent that carries a question).
        const resume = async (): Promise<void> => {
          await this.prepareSdkMessage(message, sdkMessage, sdkChannel);
          this.enqueueMessage(message);
        };
        if (this.hooks.interceptBeforeQueue && await this.hooks.interceptBeforeQueue(message, resume)) {
          debugLog(`[channel] Message ${message.messageId} handled before the queue`);
          return;
        }
        await resume();
      },
    });

    if (result.status === 'dropped') {
      const diagnostic = result.diagnostic
        ? ` chat=${result.diagnostic.chatId}` +
          ` top_level=${result.diagnostic.topLevel}` +
          ` thread=${result.diagnostic.threadMessage}` +
          ` no_mention_allowed=${result.diagnostic.noMentionAllowed}` +
          ` heuristic=${result.diagnostic.triggerDecision}`
        : '';
      debugLog(`[sdk-channel] Dropped message ${sdkMessage.messageId}: ${result.reason}${diagnostic}`);
    }
  }

  async handleSdkReactionEvent(reaction: ReactionEvent): Promise<void> {
    if (reaction.action !== 'added') return;

    const decision = routeReactionEvent({
      event: sdkReactionRouteEvent(reaction, this.botOpenId),
      botMessageTracker: this.botMessageTracker,
      passesWhitelist,
      debugLog,
      logPrefix: '[sdk-channel]',
    });
    if (decision.action === 'deliver') {
      await this.enqueueReactionMessage(decision);
    }
  }

  /**
   * A comment in a cloud document. Only one that mentions the bot, from someone who may use it, is read
   * at all; it then goes the way of a chat message: commands first, then the conversation's queue.
   */
  async handleSdkCommentEvent(comment: CommentEvent, sdkChannel?: Pick<SdkLarkChannel, 'comments'>): Promise<void> {
    const comments = sdkChannel?.comments;
    const where = `doc=${comment.fileToken} comment=${comment.commentId}`;
    if (!comments) return;
    if (!comment.mentionedBot) {
      debugLog(`[sdk-channel] Dropped comment event (${where}): the bot is not mentioned`);
      return;
    }
    const senderId = comment.operator?.openId;
    if (!senderId || senderId === this.botOpenId) {
      debugLog(`[sdk-channel] Dropped comment event (${where}): ${senderId ? 'written by the bot itself' : 'no author'}`);
      return;
    }
    if (!accessControlStore.allowsDocComment(senderId)) {
      debugLog(`[sdk-channel] Dropped comment event (${where}): ${senderId} is not on the allowlist`);
      return;
    }

    this.docComments = comments;
    const inbound = await readDocComment(comment, {
      comments,
      docTitle: (target) => this.fetchDocTitle(target),
      docText: (target) => this.fetchDocText(target),
      storeDocText: (chatId, text) => this.storeDocText(chatId, text),
    });
    if (inbound.kind === 'unsupported') {
      debugLog(`[sdk-channel] Dropped comment event (${where}): file type ${comment.fileType} has no comment support`);
      return;
    }
    if (inbound.kind === 'unreadable' || inbound.kind === 'missing') {
      debugLog(`[sdk-channel] Comment ${inbound.kind === 'missing' ? 'is not in its thread' : 'could not be read'} (${where})`);
      const note = inbound.kind === 'missing' ? DOC_COMMENT_MISSING_NOTE : DOC_COMMENT_UNREADABLE_NOTE;
      const result = await sendDocCommentReply(comments, { target: inbound.target, commentId: comment.commentId, isWhole: false }, note);
      if (result.isError) debugLog(`[sdk-channel] Could not say so in the thread (${where}): ${result.errorText ?? result.statusText}`);
      return;
    }

    const { message, target } = inbound;
    this.docCommentThreads.set(docCommentThreadKey(message.chatId, comment.commentId), {
      target, commentId: comment.commentId, isWhole: message.docComment?.isWhole === true,
    });
    const emoji = appConfig.docCommentAckEmoji;
    if (emoji && inbound.ackReplyId) {
      void comments.addReaction(target, inbound.ackReplyId, emoji).catch(() => false);
    }
    const senderName = await this.displayNameResolver.resolveUserName(senderId).catch(() => '');
    if (senderName) message.senderName = senderName;

    const resume = async (): Promise<void> => { this.enqueueMessage(message); };
    if (this.hooks.interceptBeforeQueue && await this.hooks.interceptBeforeQueue(message, resume)) {
      debugLog(`[channel] Comment ${message.messageId} handled before the queue`);
      return;
    }
    await resume();
  }

  /** Posts an answer in the comment thread a conversation belongs to. Never throws. */
  async replyToDocComment(request: { chat_id: string; thread_id?: string; text: string }): Promise<ReplySendResult> {
    const to = request.thread_id ? this.docCommentThreads.get(docCommentThreadKey(request.chat_id, request.thread_id)) : undefined;
    if (!to || !this.docComments) {
      return { sentCount: 0, statusText: 'unknown comment thread', isError: true, errorText: 'no comment thread is known for this conversation' };
    }
    return sendDocCommentReply(this.docComments, to, request.text);
  }

  private async fetchDocTitle(target: CommentTarget): Promise<string | undefined> {
    const response = await (this.client as any).drive.v1.meta.batchQuery({
      data: { request_docs: [{ doc_token: target.fileToken, doc_type: target.fileType }] },
    });
    const title = response?.data?.metas?.[0]?.title;
    return typeof title === 'string' && title.trim() ? title.trim() : undefined;
  }

  private async fetchDocText(target: CommentTarget): Promise<string | undefined> {
    const response = await (this.client as any).docx.v1.document.rawContent({
      path: { document_id: target.fileToken },
      params: { lang: 0 },
    });
    const content = response?.data?.content;
    return typeof content === 'string' ? content : undefined;
  }

  /** In the conversation's own attachment directory: the place its turns may read, and no other conversation's. */
  private async storeDocText(chatId: string, text: string): Promise<string> {
    const dir = path.join(appConfig.inboxDir, chatDirName(chatId));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'document.txt');
    const staging = `${file}.${process.pid}.tmp`;
    await fs.writeFile(staging, capUtf8Text(text, DOC_TEXT_MAX_BYTES) ?? '', { mode: 0o600 });
    await fs.rename(staging, file);
    return file;
  }

  async handleSdkCardActionEvent(event: CardActionEvent) {
    return this.cardActionHandler?.(event);
  }

  setBotOpenId(openId: string | undefined): void {
    if (openId) {
      this.botOpenId = openId;
      debugLog(`[sdk-channel] Bot open_id resolved: ${openId}`);
    }
  }

  private async prepareSdkMessage(
    message: LarkMessage,
    sdkMessage: NormalizedMessage,
    sdkChannel?: Pick<SdkLarkChannel, 'downloadResource' | 'fetchMessage' | 'addReaction'>,
  ): Promise<void> {
    await prepareInboundTurn(message, this.inboundTurnDeps(), {
      resources: sdkMessage.resources,
      sdkChannel,
    });
  }

  private enqueueMessage(message: LarkMessage): void {
    debugLog(
      `[channel] Enqueue message ${message.messageId} chat=${message.chatId} thread=${message.threadId ?? '(none)'}`
    );

    this.queue.enqueue(message.chatId, message.threadId, async () => {
      await this.processEnqueuedMessage(message);
    });
  }

  private async processEnqueuedMessage(larkMessage: LarkMessage): Promise<void> {
    const { messageId, chatId, threadId, senderId } = larkMessage;
    debugLog(
      `[channel] Queue handler start message ${messageId} chat=${chatId} thread=${threadId ?? '(none)'}`
    );

    // Bind identity for this chat/thread so MCP tools can resolve the
    // true caller without trusting agent-declared identity arguments.
    this.identitySession?.setCaller(chatId, threadId, senderId);

    if (this.controlMessageHandler && await this.controlMessageHandler(larkMessage)) {
      debugLog(`[channel] Control message handled for message ${messageId}`);
      return;
    }

    // Hook: the reference recorded the user turn in its conversation buffer here.
    this.hooks.onUserMessageRecorded?.(larkMessage);

    // Hook: the reference enriched the message with memory context here.
    const enrichedMessage = this.hooks.enrichMessage
      ? await this.hooks.enrichMessage(larkMessage)
      : larkMessage;

    if (this.messageHandler) {
      debugLog(`[channel] Calling message handler for message ${messageId}`);
      await this.messageHandler(enrichedMessage);
      debugLog(`[channel] Message handler completed for message ${messageId}`);
    } else {
      debugLog(`[channel] No message handler registered for message ${messageId}`);
    }
  }

  private async enqueueReactionMessage(
    decision: Extract<ReactionRouteDecision, { action: 'deliver' }>,
  ): Promise<void> {
    const { event, trackedMessage } = decision;
    const source = 'sdk';
    const chatId = trackedMessage.chatId;
    if (!chatId) return;

    const operatorId = event.operatorId ?? '';
    const emojiType = event.emojiType || '(unknown)';
    const senderName = operatorId ? (this.nameCache.get(operatorId) ?? generateUserAlias(operatorId)) : '';
    const chatType = this.chatTypeCache.get(chatId) ?? 'group';
    const targetText = capUtf8Text(trackedMessage.quotedContext?.text, SDK_COMMENT_CONTEXT_CAP_BYTES);
    const targetMessageType = trackedMessage.quotedContext?.msgType;
    const lines = [
      '[Reaction Event]',
      `User ${senderName || operatorId || '(unknown user)'} (${operatorId || 'unknown_open_id'}) reacted to a previous bot reply with emoji ${emojiType}.`,
      `target_bot_message_id: ${event.messageId}`,
      `chat_id: ${chatId}`,
      ...(trackedMessage.threadId ? [`thread_id: ${trackedMessage.threadId}`] : []),
      '',
      'This emoji reaction is a normal user interaction turn carried by the target bot reply. Interpret the emoji together with the target bot reply and prior context, then decide whether to continue, retry an action, ask for clarification, send a visible reply, or return [LARK_NO_REPLY]. Do not classify OK, DONE, THUMBSUP, HEART, LIKE, or MeMeMe as passive by emoji type alone.',
      ...(targetText
        ? [
            '',
            '[Target Bot Reply]',
            ...(targetMessageType ? [`message_type: ${targetMessageType}`] : []),
            targetText,
          ]
        : []),
    ];

    const reactionMessage: LarkMessage = {
      messageId: event.messageId,
      chatId,
      chatType,
      senderId: operatorId,
      ...(senderName ? { senderName } : {}),
      text: lines.join('\n'),
      currentUserText: `[Reaction]\nemoji_type: ${emojiType}`,
      messageType: 'reaction',
      parentId: event.messageId,
      ...(trackedMessage.threadId ? { threadId: trackedMessage.threadId } : {}),
      rawContent: JSON.stringify({
        event_type: 'reaction',
        source,
        target_message_id: event.messageId,
        emoji_type: emojiType,
        operator_id: operatorId,
      }),
      reaction: {
        emojiType,
        operatorId,
        targetMessageId: event.messageId,
        source,
        ...(targetMessageType ? { targetMessageType } : {}),
        ...(targetText ? { targetText } : {}),
      },
    };

    // An emoji on a task report, or on an answer under it, belongs to that report's conversation.
    const sessionThread = await this.hooks.resolveSessionThread?.(reactionMessage).catch(() => undefined);
    if (sessionThread) reactionMessage.sessionThread = sessionThread;
    this.enqueueMessage(reactionMessage);
  }

  /**
   * Fetch the bot's own open_id via the bot info API.
   * Used to filter group messages — only process those that @mention this bot.
   */
  private async fetchBotOpenId(): Promise<void> {
    try {
      const resp = await feishuApiCall('channel.botInfo.get', () =>
        this.client.request({
          method: 'GET',
          url: 'https://open.feishu.cn/open-apis/bot/v3/info',
        }),
      );
      const openId = (resp as any)?.bot?.open_id;
      if (openId) {
        this.botOpenId = openId;
        debugLog(`[channel] Bot open_id resolved: ${openId}`);
      } else {
        console.error('[channel] Warning: could not resolve bot open_id from /bot/v3/info');
      }
    } catch (err) {
      logSafeError('[channel] Warning: failed to fetch bot info:', err);
    }
  }
}
