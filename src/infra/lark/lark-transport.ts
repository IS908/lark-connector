// Ported from codex-lark-plugin v2.22.0: src/lark-transport.ts
import * as Lark from '@larksuiteoapi/node-sdk';
import { createHash } from 'node:crypto';
import {
  feishuApiCall,
  getFeishuApiCode,
  isFeishuWithdrawnMessageError,
} from './feishu-retry.js';
import { LarkTransportCardContext } from './lark-transport-card-context.js';
import { createLarkCliUserMessageFetcher } from './lark-user-message-fetch.js';
import { formatSdkFallbackLog } from './lark-transport-diagnostics.js';
import { withoutMentionAll } from './outbound-mentions.js';
import {
  editMessageViaRaw,
  recallMessageViaRaw,
  sendMessageViaRaw,
  updateCardViaRaw,
} from './lark-transport-message-api.js';
import {
  addReactionViaRaw,
  removeReactionViaRaw,
} from './lark-transport-reaction-api.js';
import {
  downloadResourceViaRaw,
  uploadFileViaRaw,
  uploadImageViaRaw,
} from './lark-transport-resource-api.js';
import type {
  LarkChatMember,
  LarkFetchedMessageContext,
  LarkTransport,
  LarkTransportOptions,
  LarkTransportSendRequest,
  LarkTransportSendResult,
  SdkLarkTransportChannel,
} from './lark-transport-contracts.js';

export { isPlaceholderCardText } from './message-content.js';
export type * from './lark-transport-contracts.js';

/** Added for lark-connector: looking up what is still in a thread. */
const THREAD_LOOKUP_PAGE = 20;
const THREAD_LOOKUP_TRIES = 3;
const THREAD_LOOKUP_TIMEOUT_MS = 8_000;
const THREAD_LOOKUP_PAUSE_MS = 10 * 60_000;

/** Added for lark-connector: how many reply targets that are gone are remembered, with what became of the reply. */
const GONE_TARGETS = 200;

function httpStatus(err: unknown): number | undefined {
  const raw = err as { response?: { status?: unknown }; status?: unknown } | null;
  const status = raw?.response?.status ?? raw?.status;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Added for lark-connector: the message a reply was meant for is gone. Told the way the channel SDK
 * tells it, so that a reply inside a thread and one outside agree on when to look for another place.
 */
function isReplyTargetGone(err: unknown): boolean {
  const code = getFeishuApiCode(err);
  if (code !== null) return code === 230011 || code === 230017 || code === 230020;
  const status = httpStatus(err);
  if (status === 404) return true;
  // Feishu also answers a reply to a withdrawn message with a plain 400 that carries no code.
  const msg = (err as { response?: { data?: { msg?: unknown } } } | null)?.response?.data?.msg;
  return status === 400 && typeof msg === 'string' && msg.toLowerCase().includes('withdrawn');
}

/** Added for lark-connector: Feishu said no. Unlike a timeout or a broken connection, nothing was sent. */
function isRefusal(err: unknown): boolean {
  if (getFeishuApiCode(err) !== null) return true;
  const status = httpStatus(err);
  return status !== undefined && status >= 400 && status < 500;
}

class DefaultLarkTransport implements LarkTransport {
  private readonly sdkChannel?: SdkLarkTransportChannel;
  private readonly rawClient?: Lark.Client;
  private readonly cardContext: LarkTransportCardContext;
  /**
   * Added for lark-connector: reply target that is gone → the message of its thread that took the
   * reply instead, or, when none did, which messages were asked.
   */
  private readonly goneTargets = new Map<string, { anchor?: string; asked: string }>();
  /** Added for lark-connector: the app may not read the messages of a thread; it is not asked again before this time. */
  private threadLookupPausedUntil = 0;

  constructor(opts: LarkTransportOptions) {
    this.sdkChannel = opts.sdkChannel;
    this.rawClient = opts.sdkChannel?.rawClient ?? opts.rawClient;
    this.cardContext = new LarkTransportCardContext({
      sdkChannel: this.sdkChannel,
      rawClient: this.rawClient,
      outboundMessageContextCache: opts.outboundMessageContextCache,
      userMessageFetcher: opts.userMessageFetcher,
    });
  }

  /**
   * Added for lark-connector. The channel SDK answers a reply target that is gone by posting the
   * message to the chat on its own, which takes an answer out of the thread it belongs to. Inside a
   * thread the reply is therefore made directly, and when its target is gone it is hung on another
   * message of the same thread. Resolves with null when no message of the thread takes it.
   */
  private async sendWithinThread(request: LarkTransportSendRequest, anchors: string[]): Promise<LarkTransportSendResult | null> {
    const target = request.replyTo!;
    const asked = anchors.join(',');
    const known = this.goneTargets.get(target);
    // Nothing new to ask since the last time nothing took it.
    if (known && !known.anchor && known.asked === asked) return null;
    const candidates = known
      ? [...(known.anchor ? [known.anchor] : []), ...anchors.filter((id) => id !== known.anchor)]
      : [target, ...anchors];
    for (const candidate of candidates) {
      const sent = await this.replyTo(request, target, candidate);
      if (!sent) continue;
      if (candidate !== target && known?.anchor !== candidate) this.rememberStandIn(target, candidate, asked);
      return sent;
    }
    // Nothing the connector remembers takes it. What it remembers is little after a restart, and
    // what it took for the thread's first message may be gone too: Feishu is asked what is there.
    if (request.threadId) {
      for (const candidate of await this.messagesStillInThread(request.threadId, new Set([target, ...candidates]))) {
        const sent = await this.replyTo(request, target, candidate);
        if (!sent) continue;
        this.rememberStandIn(target, candidate, asked);
        return sent;
      }
    }
    console.error(`[lark-transport] reply target ${target} is gone and no other message of its thread takes a reply`);
    this.rememberGone(target, { asked });
    return null;
  }

  /**
   * One attempt to hang the message on `candidate`. Null when that message does not take it: the
   * target, because it is gone; a stand-in, for whatever reason it gives. A timeout or a broken
   * connection is thrown, never passed over: the message may have arrived.
   */
  private async replyTo(request: LarkTransportSendRequest, target: string, candidate: string): Promise<LarkTransportSendResult | null> {
    const standsIn = candidate !== target;
    try {
      return await sendMessageViaRaw(this.requireRawClient(), {
        ...request,
        replyTo: candidate,
        // The target itself is answered as it always was; any other message has to be told to keep the answer in the thread.
        ...(standsIn ? { replyInThread: true } : {}),
        // A key Feishu has seen with a reply it refused is not offered again with another message.
        ...(standsIn && request.uuid ? { uuid: createHash('sha256').update(`${request.uuid}:${candidate}`).digest('hex').slice(0, 32) } : {}),
      });
    } catch (err) {
      if (standsIn ? !isRefusal(err) : !isReplyTargetGone(err)) throw err;
      return null;
    }
  }

  private rememberStandIn(target: string, candidate: string, asked: string): void {
    console.error(`[lark-transport] reply target ${target} is gone; the message stays in its thread as a reply to ${candidate}`);
    this.rememberGone(target, { anchor: candidate, asked });
  }

  /**
   * The latest messages of a thread that were neither withdrawn nor deleted, newest first, without
   * `except`. Empty when Feishu does not say: reading a chat's messages needs a permission of its
   * own, and an app without it is not asked again for a while.
   */
  private async messagesStillInThread(threadId: string, except: ReadonlySet<string>): Promise<string[]> {
    if (Date.now() < this.threadLookupPausedUntil) return [];
    try {
      const response = await feishuApiCall('lark_transport.thread_messages.list', () =>
        this.requireRawClient().im.v1.message.list({
          params: { container_id_type: 'thread', container_id: threadId, sort_type: 'ByCreateTimeDesc', page_size: THREAD_LOOKUP_PAGE },
        } as any), { attempts: 1, timeoutMs: THREAD_LOOKUP_TIMEOUT_MS });
      const items = ((response as { data?: { items?: Array<{ message_id?: unknown; deleted?: unknown }> } })?.data?.items ?? []);
      return items
        .filter((item) => item.deleted !== true && typeof item.message_id === 'string' && !except.has(item.message_id))
        .map((item) => item.message_id as string)
        .slice(0, THREAD_LOOKUP_TRIES);
    } catch (err) {
      const code = getFeishuApiCode(err);
      const why = code !== null ? `code ${code}` : httpStatus(err) !== undefined ? `HTTP ${httpStatus(err)}` : 'no answer';
      // Only a missing permission will still be missing a moment later; a rate limit or an error about this one thread will not.
      const status = httpStatus(err);
      if (code === 230027 || code === 99991672 || status === 401 || status === 403) {
        this.threadLookupPausedUntil = Date.now() + THREAD_LOOKUP_PAUSE_MS;
        console.error(`[lark-transport] the messages of a thread could not be looked up (${why}); not tried again for ${THREAD_LOOKUP_PAUSE_MS / 60_000} minutes. Reading a group's messages needs the permission im:message.group_msg besides im:message:readonly.`);
      } else {
        console.error(`[lark-transport] the messages of a thread could not be looked up (${why})`);
      }
      return [];
    }
  }

  private rememberGone(target: string, what: { anchor?: string; asked: string }): void {
    this.goneTargets.delete(target);
    this.goneTargets.set(target, what);
    while (this.goneTargets.size > GONE_TARGETS) this.goneTargets.delete(this.goneTargets.keys().next().value as string);
  }

  async sendMessage(asked: LarkTransportSendRequest): Promise<LarkTransportSendResult> {
    // Added for lark-connector: nothing that leaves here notifies everyone in a chat. Checked at the last
    // step, so that it holds for answers, notices, reports and whatever is added later. The "thinking"
    // bubble writes through a request of its own and does the same check there.
    const request = { ...asked, input: withoutMentionAll(asked.input) };
    // Added for lark-connector: a reply inside a thread.
    if (request.replyTo && request.threadAnchors && this.rawClient) {
      const anchors = [...new Set(request.threadAnchors)].filter((id) => id && id !== request.replyTo);
      const sent = await this.sendWithinThread(request, anchors);
      if (sent) return sent;
      // Nothing in the thread takes the message: from here on as for a message outside a thread.
      // Where the SDK would send it, it would find the target gone once more and then post to the
      // chat; that is done here without asking again.
      const posted = this.sdkWouldSend(request) ? await this.postToChat(request) : await this.sendAnywhere(request);
      return { ...posted, outsideThread: true };
    }
    return await this.sendAnywhere(request);
  }

  private async sendAnywhere(request: LarkTransportSendRequest): Promise<LarkTransportSendResult> {
    if (
      !request.forceRaw &&
      !request.uuid &&
      this.sdkChannel?.send &&
      ('text' in request.input || 'card' in request.input)
    ) {
      const opts =
        request.replyTo || request.replyInThread
          ? {
              ...(request.replyTo ? { replyTo: request.replyTo } : {}),
              ...(request.replyInThread ? { replyInThread: true } : {}),
            }
          : undefined;
      try {
        return await this.sdkChannel.send(request.chatId, request.input, opts);
      } catch (err) {
        if (isFeishuWithdrawnMessageError(err)) {
          console.error(
            `[lark-transport] SDK send skipped: target message ${request.replyTo ?? '(none)'} was withdrawn; code=${getFeishuApiCode(err)}; raw OpenAPI fallback suppressed`,
          );
          throw err;
        }
        console.error(formatSdkFallbackLog('send', err));
        if (!this.rawClient) throw err;
      }
    }

    // Added for lark-connector: a message with an id is sent here and not by the SDK, so that a repeat of
    // it can be told. What becomes of it when its target is gone must not depend on that: the SDK posts
    // it to the chat, and so does this.
    if (request.uuid && request.replyTo && this.sdkWouldSend(request)) {
      try {
        return await sendMessageViaRaw(this.requireRawClient(), request);
      } catch (err) {
        if (!isReplyTargetGone(err)) throw err;
        console.error(`[lark-transport] reply target ${request.replyTo} is gone; the message is posted to the chat`);
        return await this.postToChat(request);
      }
    }
    return await sendMessageViaRaw(this.requireRawClient(), request);
  }

  /** Added for lark-connector: text and cards are what the SDK sends when the message carries no id. */
  private sdkWouldSend(request: LarkTransportSendRequest): boolean {
    return !request.forceRaw && Boolean(this.sdkChannel?.send) && ('text' in request.input || 'card' in request.input);
  }

  /** Added for lark-connector: the message on its own in the chat, after the one it answered turned out to be gone. */
  private async postToChat(request: LarkTransportSendRequest): Promise<LarkTransportSendResult> {
    const { replyTo: _gone, replyInThread: _thread, threadAnchors: _asked, threadId: _topic, ...toChat } = request;
    return await sendMessageViaRaw(this.requireRawClient(), {
      ...toChat,
      // An id Feishu has seen with a reply it refused is not offered again with another request.
      ...(request.uuid ? { uuid: createHash('sha256').update(`${request.uuid}:chat`).digest('hex').slice(0, 32) } : {}),
    });
  }

  async getChatMembers(chatId: string): Promise<LarkChatMember[]> {
    if (this.sdkChannel?.getChatMembers) {
      return await this.sdkChannel.getChatMembers(chatId, {
        idType: 'open_id',
        pageSize: 100,
        maxPages: 1000,
      });
    }

    const members: LarkChatMember[] = [];
    let pageToken: string | undefined;
    for (let page = 0; page < 1000; page++) {
      const response = await feishuApiCall('lark_transport.chat_members.get', () =>
        this.requireRawClient().im.v1.chatMembers.get({
          path: { chat_id: chatId },
          params: {
            member_id_type: 'open_id',
            page_size: 100,
            ...(pageToken ? { page_token: pageToken } : {}),
          },
        } as any));
      for (const item of response?.data?.items ?? []) {
        if (!item.member_id) continue;
        members.push({
          id: item.member_id,
          idType: 'open_id',
          ...(item.name ? { name: item.name } : {}),
          ...(item.tenant_key ? { tenantKey: item.tenant_key } : {}),
        });
      }
      if (!response?.data?.has_more || !response.data.page_token) return members;
      pageToken = response.data.page_token;
    }
    throw new Error(`Chat ${chatId} roster exceeds the safe pagination limit`);
  }

  async editMessage(asked: { messageId: string; text: string }): Promise<void> {
    const request = withoutMentionAll(asked); // Added for lark-connector, as in sendMessage.
    if (this.sdkChannel?.editMessage) {
      await this.sdkChannel.editMessage(request.messageId, request.text);
      return;
    }
    await editMessageViaRaw(this.requireRawClient(), request);
  }

  async updateCard(asked: { messageId: string; card: object | string }): Promise<void> {
    const request = withoutMentionAll(asked); // Added for lark-connector, as in sendMessage.
    if (this.sdkChannel?.updateCard) {
      const card = typeof request.card === 'string' ? JSON.parse(request.card) : request.card;
      await this.sdkChannel.updateCard(request.messageId, card);
      return;
    }
    await updateCardViaRaw(this.requireRawClient(), request);
  }

  async recallMessage(messageId: string): Promise<void> {
    if (this.sdkChannel?.recallMessage) {
      try {
        await this.sdkChannel.recallMessage(messageId);
        return;
      } catch (err) {
        console.error(formatSdkFallbackLog('recall', err));
        if (!this.rawClient) throw err;
      }
    }
    await recallMessageViaRaw(this.requireRawClient(), messageId);
  }

  async addReaction(messageId: string, emojiType: string): Promise<string | undefined> {
    if (this.sdkChannel?.addReaction) {
      return await this.sdkChannel.addReaction(messageId, emojiType);
    }
    return await addReactionViaRaw(this.requireRawClient(), messageId, emojiType);
  }

  async removeReaction(messageId: string, reactionId: string): Promise<void> {
    if (this.sdkChannel?.removeReaction) {
      await this.sdkChannel.removeReaction(messageId, reactionId);
      return;
    }
    await removeReactionViaRaw(this.requireRawClient(), messageId, reactionId);
  }

  async removeReactionByEmoji(messageId: string, emojiType: string): Promise<boolean> {
    if (this.sdkChannel?.removeReactionByEmoji) {
      return await this.sdkChannel.removeReactionByEmoji(messageId, emojiType);
    }
    return false;
  }

  async downloadResource(messageId: string, fileKey: string, resourceType: 'image' | 'file'): Promise<unknown> {
    // Changed for lark-connector: the platform's own client first. It hands the file over as a stream, which
    // is cut off at the size limit while it is written; the channel SDK reads the whole file into memory
    // before anything can say it is too large.
    if (this.rawClient) return await downloadResourceViaRaw(this.rawClient, messageId, fileKey, resourceType);
    if (this.sdkChannel?.downloadResource) {
      return await this.sdkChannel.downloadResource(messageId, fileKey, resourceType);
    }
    return await downloadResourceViaRaw(this.requireRawClient(), messageId, fileKey, resourceType);
  }

  async uploadImage(data: Buffer): Promise<string | undefined> {
    return await uploadImageViaRaw(this.requireRawClient(), data);
  }

  async uploadFile(data: Buffer, fileName: string): Promise<string | undefined> {
    return await uploadFileViaRaw(this.requireRawClient(), data, fileName);
  }

  async fetchMessageText(messageId: string): Promise<string | null> {
    return await this.cardContext.fetchMessageText(messageId);
  }

  async fetchMessageContext(messageId: string): Promise<LarkFetchedMessageContext | null> {
    return await this.cardContext.fetchMessageContext(messageId);
  }

  private requireRawClient(): Lark.Client {
    if (!this.rawClient) {
      throw new Error('Lark rawClient is required for this transport operation but is unavailable');
    }
    return this.rawClient;
  }
}

export function createLarkTransport(opts: LarkTransportOptions): LarkTransport {
  return new DefaultLarkTransport(opts);
}

export function createOpenApiLarkTransport(
  client: Lark.Client,
  opts: Pick<LarkTransportOptions, 'outboundMessageContextCache' | 'userMessageFetcher'> = {},
): LarkTransport {
  return createLarkTransport({
    rawClient: client,
    ...opts,
    userMessageFetcher: opts.userMessageFetcher ?? createLarkCliUserMessageFetcher(),
  });
}

export function createSdkLarkTransport(
  sdkChannel: SdkLarkTransportChannel,
  fallbackClient?: Lark.Client,
  opts: Pick<LarkTransportOptions, 'outboundMessageContextCache' | 'userMessageFetcher'> = {},
): LarkTransport {
  return createLarkTransport({
    sdkChannel,
    rawClient: fallbackClient,
    ...opts,
    userMessageFetcher: opts.userMessageFetcher ?? createLarkCliUserMessageFetcher(),
  });
}
