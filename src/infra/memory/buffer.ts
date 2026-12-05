// Ported from codex-lark-plugin v2.22.0: src/memory/buffer.ts
import { appConfig } from '../../config.js';
import { logSafeError } from '../lark/safe-log.js';

/** Longest delay one Node timer can hold; a longer one would fire almost immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface BufferedMessage {
  role: 'user' | 'assistant';
  senderId: string;
  text: string;
  timestamp: string;
  messageId?: string;
  threadId?: string;
  messageType?: string;
  timestampMs?: number;
  messagePosition?: string;
}

export type ConversationFlushReason = 'auto' | 'manual' | 'new_session' | 'agent_switch';

export interface ConversationFlushRequest {
  chatId: string;
  threadId?: string;
  messages: BufferedMessage[];
  reason: ConversationFlushReason;
}

export interface ConversationFlushHandlerResult {
  summary?: string;
}

export interface ConversationFlushResult {
  status: 'flushed' | 'empty' | 'busy';
  messageCount: number;
  summary?: string;
}

export type ConversationFlushHandler = (request: ConversationFlushRequest) => Promise<ConversationFlushHandlerResult | void>;

/**
 * Per-chat conversation buffer (Layer 1 — short-term/working memory).
 * Tracks raw messages and manages auto-flush timers.
 *
 * The buffer lives in memory only. After a restart it is empty and no timer is armed until the
 * next message is recorded, so nothing is re-armed from disk.
 */
export class ConversationBuffer {
  private buffers = new Map<string, BufferedMessage[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  private flushing = new Set<string>(); // guard against re-entry during flush
  private flushHandler: ConversationFlushHandler | null = null;
  private stopped = false;

  setFlushHandler(handler: ConversationFlushHandler): void {
    this.flushHandler = handler;
  }

  record(chatId: string, message: BufferedMessage): void {
    if (!this.buffers.has(chatId)) {
      this.buffers.set(chatId, []);
    }
    this.buffers.get(chatId)!.push(message);
    // A message that arrives while this chat is being flushed stays buffered for the next flush.
    // The running flush re-arms the timer when it ends, whether it succeeds or fails.
    if (!this.flushing.has(chatId)) this.resetTimer(chatId);
  }

  getMessages(chatId: string): BufferedMessage[] {
    return this.buffers.get(chatId) ?? [];
  }

  clear(chatId: string): void {
    this.buffers.delete(chatId);
    this.clearTimer(chatId);
  }

  /**
   * Cancels every inactivity timer and arms none afterwards. Buffered messages are kept, and
   * `flushNow` still works, so a caller may flush explicitly while shutting down.
   */
  stop(): void {
    this.stopped = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }

  async flushNow(
    chatId: string,
    options: {
      threadId?: string;
      /** Flush only what was said outside topic threads. Ignored when `threadId` is given. */
      mainOnly?: boolean;
      reason?: ConversationFlushReason;
      commitBeforeRemove?: (result: ConversationFlushHandlerResult | void) => Promise<void>;
    } = {},
  ): Promise<ConversationFlushResult> {
    const messages = this.selectMessages(chatId, options.threadId, options.mainOnly);
    if (messages.length === 0) return { status: 'empty', messageCount: 0 };
    if (this.flushing.has(chatId)) return { status: 'busy', messageCount: messages.length };

    console.error(
      `[buffer] ${options.reason ?? 'manual'} flush triggered for chat ${chatId}`
      + `${options.threadId ? ` thread=${options.threadId}` : ''} (${messages.length} messages)`,
    );

    this.clearTimer(chatId);
    this.flushing.add(chatId);
    try {
      if (!this.flushHandler) {
        throw new Error('Conversation flush handler is not configured.');
      }
      const result = await this.flushHandler({
        chatId,
        ...(options.threadId ? { threadId: options.threadId } : {}),
        messages: [...messages],
        reason: options.reason ?? 'manual',
      });
      await options.commitBeforeRemove?.(result);
      this.removeMessages(chatId, messages);
      return {
        status: 'flushed',
        messageCount: messages.length,
        ...(result?.summary ? { summary: result.summary } : {}),
      };
    } catch (err) {
      this.resetTimer(chatId);
      throw err;
    } finally {
      this.flushing.delete(chatId);
    }
  }

  private resetTimer(chatId: string): void {
    this.clearTimer(chatId);
    if (this.stopped) return;

    const timeoutMs = Math.min(appConfig.inactivityHours * 60 * 60 * 1000, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(async () => {
      await this.triggerFlush(chatId);
    }, timeoutMs);

    // Don't hold the process open for flush timers
    timer.unref();
    this.timers.set(chatId, timer);
  }

  private clearTimer(chatId: string): void {
    const existing = this.timers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(chatId);
    }
  }

  private async triggerFlush(chatId: string): Promise<void> {
    try {
      await this.flushNow(chatId, { reason: 'auto' });
    } catch (err) {
      logSafeError(`[buffer] Flush failed for chat ${chatId}:`, err);
    }
  }

  private selectMessages(chatId: string, threadId?: string, mainOnly?: boolean): BufferedMessage[] {
    const messages = this.buffers.get(chatId) ?? [];
    // Always a copy: messages recorded while the flush runs must not join the set being removed.
    if (threadId) return messages.filter((message) => message.threadId === threadId);
    return mainOnly ? messages.filter((message) => !message.threadId) : [...messages];
  }

  /** Drops the oldest buffered messages of a chat so that at most `keep` remain. Returns how many were dropped. */
  dropOldest(chatId: string, keep: number): number {
    const existing = this.buffers.get(chatId);
    if (!existing || existing.length <= keep) return 0;
    const dropped = existing.length - keep;
    this.buffers.set(chatId, existing.slice(dropped));
    return dropped;
  }

  private removeMessages(chatId: string, flushed: BufferedMessage[]): void {
    const existing = this.buffers.get(chatId);
    if (!existing) return;
    const flushedSet = new Set(flushed);
    const remaining = existing.filter((message) => !flushedSet.has(message));
    if (remaining.length === 0) {
      this.buffers.delete(chatId);
      this.clearTimer(chatId);
      return;
    }
    this.buffers.set(chatId, remaining);
    this.resetTimer(chatId);
  }
}
