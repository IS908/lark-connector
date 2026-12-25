// Ported from codex-lark-plugin v2.22.0: src/memory/buffer.ts
import { appConfig } from '../../config.js';
import type { BufferJournal } from './buffer-journal.js';
import { logSafeError } from '../lark/safe-log.js';

/** Longest delay one Node timer can hold; a longer one would fire almost immediately. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;
/** A chat read back at start that is already due is archived this long after the start, not during it. */
const RESTORE_GRACE_MS = 60_000;
/** Chats that are due at the same moment after a start are archived this far apart. */
const RESTORE_STAGGER_MS = 10_000;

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
 * Without a journal the buffer lives in memory only and is empty after a restart. With one, every
 * change is written through to disk, and `restore()` reads the turns back and re-arms their timers.
 */
/** Added for lark-connector: how long after a failed automatic flush the first new attempt comes. */
const FIRST_RETRY_MS = 15 * 60 * 1000;

export class ConversationBuffer {
  private buffers = new Map<string, BufferedMessage[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  private flushing = new Set<string>(); // guard against re-entry during flush
  private flushHandler: ConversationFlushHandler | null = null;
  private stopped = false;
  private readonly journal: BufferJournal | null;

  constructor(options: { journal?: BufferJournal } = {}) {
    this.journal = options.journal ?? null;
  }

  /**
   * Reads back the turns a previous process left unarchived. Each chat's inactivity period goes on
   * counting from its last turn; one that is over already ends shortly after the start.
   * Returns the number of chats restored.
   */
  restore(now: number = Date.now()): number {
    if (!this.journal) return 0;
    const inactivityMs = appConfig.inactivityHours * 60 * 60 * 1000;
    let restored = 0;
    let due = 0;
    for (const [chatId, messages] of this.journal.load()) {
      if (messages.length === 0) continue;
      // Written back as read: a line a crash cut off must not run into the next turn appended to the file.
      this.journal.replace(chatId, messages);
      // Turns recorded before the restore ran are newer than anything on disk.
      this.buffers.set(chatId, [...messages, ...(this.buffers.get(chatId) ?? [])]);
      restored += 1;
      const last = messages[messages.length - 1]!;
      const lastAt = last.timestampMs ?? Date.parse(last.timestamp);
      const remaining = Number.isFinite(lastAt) ? inactivityMs - (now - lastAt) : 0;
      this.resetTimer(chatId, remaining > RESTORE_GRACE_MS ? remaining : RESTORE_GRACE_MS + RESTORE_STAGGER_MS * due++);
    }
    return restored;
  }

  setFlushHandler(handler: ConversationFlushHandler): void {
    this.flushHandler = handler;
  }

  record(chatId: string, message: BufferedMessage): void {
    if (!this.buffers.has(chatId)) {
      this.buffers.set(chatId, []);
    }
    this.buffers.get(chatId)!.push(message);
    this.journal?.append(chatId, message);
    // A message that arrives while this chat is being flushed stays buffered for the next flush.
    // The running flush re-arms the timer when it ends, whether it succeeds or fails.
    if (!this.flushing.has(chatId)) this.resetTimer(chatId);
  }

  /** The chats that have turns waiting. */
  chatIds(): string[] {
    return [...this.buffers.keys()];
  }

  getMessages(chatId: string): BufferedMessage[] {
    return this.buffers.get(chatId) ?? [];
  }

  clear(chatId: string): void {
    this.buffers.delete(chatId);
    this.clearTimer(chatId);
    this.autoFailures.delete(chatId);
    this.journal?.replace(chatId, []);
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
      // Added for lark-connector: a flush that worked, whoever asked for it, ends the count of failures.
      this.autoFailures.delete(chatId);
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

  private resetTimer(chatId: string, delayMs: number = appConfig.inactivityHours * 60 * 60 * 1000): void {
    this.clearTimer(chatId);
    if (this.stopped) return;

    const timeoutMs = Math.min(delayMs, MAX_TIMER_DELAY_MS);
    const timer = setTimeout(async () => {
      await this.triggerFlush(chatId);
    }, timeoutMs);

    // Don't hold the process open for flush timers
    timer.unref();
    this.timers.set(chatId, timer);
  }

  /** Added for lark-connector: automatic flushes of a chat that failed in a row. */
  private autoFailures = new Map<string, number>();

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
      // Changed for lark-connector: tried again soon, not a whole quiet period later. What made it
      // fail (no network, a machine that went to sleep under it) is usually over in minutes. The
      // wait doubles with every failure in a row and is never longer than the quiet period.
      const failures = (this.autoFailures.get(chatId) ?? 0) + 1;
      this.autoFailures.set(chatId, failures);
      const period = appConfig.inactivityHours * 60 * 60 * 1000;
      if ((this.buffers.get(chatId)?.length ?? 0) > 0) this.resetTimer(chatId, Math.min(FIRST_RETRY_MS * 2 ** Math.min(failures - 1, 16), period));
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
    const kept = existing.slice(dropped);
    this.buffers.set(chatId, kept);
    this.journal?.replace(chatId, kept);
    return dropped;
  }

  private removeMessages(chatId: string, flushed: BufferedMessage[]): void {
    const existing = this.buffers.get(chatId);
    if (!existing) return;
    const flushedSet = new Set(flushed);
    const remaining = existing.filter((message) => !flushedSet.has(message));
    this.journal?.replace(chatId, remaining);
    if (remaining.length === 0) {
      this.buffers.delete(chatId);
      this.clearTimer(chatId);
      return;
    }
    this.buffers.set(chatId, remaining);
    this.resetTimer(chatId);
  }
}
