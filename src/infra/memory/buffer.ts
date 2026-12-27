// Ported from codex-lark-plugin v2.22.0: src/memory/buffer.ts
import { appConfig } from '../../config.js';
import type { BufferJournal } from './buffer-journal.js';
import type { FlushGate } from './flush-gate.js';
import { redactErrorForLog } from '../lark/safe-log.js';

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
// Added for lark-connector, with the gate (see flush-gate.ts): archiving waits for a machine that is awake and online.
/** A timer that fires this much later than it was due was held up by the machine's sleep. */
const LATE_MEANS_ASLEEP_MS = 30_000;
/** After a wake-up the network takes a moment, and so does whatever tunnel the agents go through. */
const SETTLE_AFTER_WAKE_MS = 60_000;
/** With no network, looked at again after this long; twice as long each time, up to the limit below. */
const OFFLINE_RECHECK_MS = 60_000;
const OFFLINE_RECHECK_MAX_MS = 5 * 60_000;
/**
 * Looks in a row that found no network before the flush is tried regardless: about 40 minutes. The
 * probe may be wrong (its address blocked where the agents get through), and must not keep a
 * conversation from ever being archived.
 */
const MAX_OFFLINE_HOLDS = 10;
/** A flush that failed with the machine asleep or offline under it comes again this soon. */
const RETRY_AFTER_DISTURBANCE_MS = 60_000;

/** Added for lark-connector: what waits to be archived in one chat, and why it has not been. */
export interface ArchiveState {
  /** Buffered messages. */
  pending: number;
  /** An automatic flush is due and waits for this. */
  waitingFor?: string;
  /** The automatic flush that failed last, when nothing has worked since. */
  lastFailure?: { at: number; reason: string };
  /** When the next automatic attempt comes, after a failure. */
  nextAttemptAt?: number;
}

/** Added for lark-connector. */
function minutes(ms: number): string {
  const n = Math.round(ms / 60_000);
  return n < 60 ? `${Math.max(n, 1)}min` : `${Math.floor(n / 60)}h${n % 60 ? `${n % 60}min` : ''}`;
}

/** Added for lark-connector: an error as a few words on one line, with nothing of a request or an answer in it. */
function inOneLine(err: unknown): string {
  const safe = redactErrorForLog(err) as { message?: unknown; status?: unknown } | string | undefined;
  const message = typeof safe === 'string' ? safe : typeof safe?.message === 'string' ? safe.message : String(safe?.message ?? 'unknown error');
  const status = typeof safe === 'object' && typeof safe?.status === 'number' ? ` (HTTP ${safe.status})` : '';
  return `${message.replace(/\s+/g, ' ').trim().slice(0, 300)}${status}`;
}

export class ConversationBuffer {
  private buffers = new Map<string, BufferedMessage[]>();
  private timers = new Map<string, NodeJS.Timeout>();
  private flushing = new Set<string>(); // guard against re-entry during flush
  private flushHandler: ConversationFlushHandler | null = null;
  private stopped = false;
  private readonly journal: BufferJournal | null;
  // Added for lark-connector. Without a gate an automatic flush starts whenever its time has come.
  private readonly gate: FlushGate | null;
  private readonly now: () => number;
  /** When each chat's timer is due. */
  private dueAt = new Map<string, number>();
  /** Looks in a row that found no network, per chat. */
  private offlineHolds = new Map<string, number>();
  /** What a due flush waits for, per chat. */
  private waitingFor = new Map<string, string>();
  private lastFailure = new Map<string, { at: number; reason: string }>();
  /** How many messages each chat has had recorded, to tell whether one came while a flush ran. */
  private recorded = new Map<string, number>();

  constructor(options: { journal?: BufferJournal; gate?: FlushGate; now?: () => number } = {}) {
    this.journal = options.journal ?? null;
    this.gate = options.gate ?? null;
    this.now = options.now ?? Date.now;
  }

  /** Added for lark-connector. */
  archiveState(chatId: string): ArchiveState {
    const pending = this.buffers.get(chatId)?.length ?? 0;
    const waitingFor = this.waitingFor.get(chatId);
    const lastFailure = this.lastFailure.get(chatId);
    const nextAttemptAt = this.dueAt.get(chatId);
    if (pending === 0) return { pending };
    return {
      pending,
      ...(waitingFor ? { waitingFor } : {}),
      ...(lastFailure ? { lastFailure: { ...lastFailure } } : {}),
      ...(lastFailure && !waitingFor && nextAttemptAt !== undefined ? { nextAttemptAt } : {}),
    };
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
    // Added for lark-connector: the conversation goes on. A flush that was put off is not due any
    // more, and one that is running and fails is not tried again in a minute.
    this.recorded.set(chatId, (this.recorded.get(chatId) ?? 0) + 1);
    this.stopWaiting(chatId);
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
    this.forgetTrouble(chatId);
    this.recorded.delete(chatId);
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
    this.dueAt.clear();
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
      this.forgetTrouble(chatId);
      return {
        status: 'flushed',
        messageCount: messages.length,
        ...(result?.summary ? { summary: result.summary } : {}),
      };
    } catch (err) {
      // Added for lark-connector: what is armed now is a whole quiet period, whatever was waited for before.
      this.stopWaiting(chatId);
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
    // Added for lark-connector: when it is due, to tell a timer that the machine's sleep held up.
    const dueAt = this.now() + timeoutMs;
    const timer = setTimeout(async () => {
      // Its own entry goes: a timer found afterwards was armed by a message that arrived meanwhile.
      if (this.timers.get(chatId) === timer) {
        this.timers.delete(chatId);
        this.dueAt.delete(chatId);
      }
      await this.triggerFlush(chatId, this.now() - dueAt);
    }, timeoutMs);

    // Don't hold the process open for flush timers
    timer.unref();
    this.timers.set(chatId, timer);
    this.dueAt.set(chatId, dueAt);
  }

  /** Added for lark-connector: automatic flushes of a chat that failed in a row. */
  private autoFailures = new Map<string, number>();

  private clearTimer(chatId: string): void {
    const existing = this.timers.get(chatId);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(chatId);
    }
    this.dueAt.delete(chatId);
  }

  /** Added for lark-connector: no due flush waits for the machine any more. */
  private stopWaiting(chatId: string): void {
    this.offlineHolds.delete(chatId);
    this.waitingFor.delete(chatId);
  }

  /** Added for lark-connector: nothing waits and nothing failed any more. */
  private forgetTrouble(chatId: string): void {
    this.stopWaiting(chatId);
    this.lastFailure.delete(chatId);
  }

  /** Added for lark-connector: a due flush is not started now. Said once, however often it is looked at again. */
  private putOff(chatId: string, reason: string, delayMs: number): void {
    if (this.waitingFor.get(chatId) !== reason) {
      console.error(`[buffer] automatic flush for chat ${chatId} put off: ${reason}; it runs once the machine is awake and online`);
    }
    this.waitingFor.set(chatId, reason);
    this.resetTimer(chatId, delayMs);
  }

  /**
   * Added for lark-connector: whether a flush that is due may start. A timer that fires late was
   * held up by the machine's sleep, and what a probe says at the moment of waking is not to be
   * trusted; with no network the flush waits, for a limited number of looks.
   */
  private async mayStart(chatId: string, lateMs: number): Promise<boolean> {
    if (!this.gate) return true;
    if (lateMs > LATE_MEANS_ASLEEP_MS) {
      this.putOff(chatId, 'the machine was asleep', SETTLE_AFTER_WAKE_MS);
      return false;
    }
    const holds = this.offlineHolds.get(chatId) ?? 0;
    if (holds >= MAX_OFFLINE_HOLDS) return true;
    const online = await this.gate.online().catch(() => true);
    // While the network was looked for, the chat may have gone on, been cleared, or the buffer stopped.
    if (this.stopped || this.timers.has(chatId) || this.flushing.has(chatId) || (this.buffers.get(chatId)?.length ?? 0) === 0) return false;
    if (online) return true;
    this.offlineHolds.set(chatId, holds + 1);
    this.putOff(chatId, 'no network', Math.min(OFFLINE_RECHECK_MS * 2 ** holds, OFFLINE_RECHECK_MAX_MS));
    return false;
  }

  private async triggerFlush(chatId: string, lateMs = 0): Promise<void> {
    if (!await this.mayStart(chatId, lateMs)) return;
    this.stopWaiting(chatId);
    const recordedBefore = this.recorded.get(chatId) ?? 0;
    const watch = this.gate?.watch();
    try {
      await this.flushNow(chatId, { reason: 'auto' });
      watch?.stop();
    } catch (err) {
      // Changed for lark-connector: tried again soon, not a whole quiet period later. The wait
      // doubles with every failure in a row and is never longer than the quiet period. A flush that
      // the machine slept through, or lost its network under, says nothing about the agent: that
      // one comes again within a minute.
      const disturbed = watch ? await watch.disturbed().catch(() => null) : null;
      const pending = this.buffers.get(chatId)?.length ?? 0;
      // A chat that was emptied meanwhile has nothing to count a failure against.
      const failures = pending > 0 ? (this.autoFailures.get(chatId) ?? 0) + 1 : 0;
      if (pending > 0) this.autoFailures.set(chatId, failures);
      const period = appConfig.inactivityHours * 60 * 60 * 1000;
      // Somebody wrote while it ran: the conversation is going on, and it is archived when it has gone quiet again.
      const talking = (this.recorded.get(chatId) ?? 0) !== recordedBefore;
      const delay = talking ? period : Math.min((disturbed ? RETRY_AFTER_DISTURBANCE_MS : FIRST_RETRY_MS) * 2 ** Math.min(failures - 1, 16), period);
      const reason = `${inOneLine(err)}${disturbed ? `; ${disturbed}` : ''}`;
      // One line, and nothing of the conversation in it.
      console.error(`[buffer] automatic flush failed for chat ${chatId} (${pending} messages): ${reason}; ${pending > 0 ? `next attempt in ${minutes(delay)}` : 'nothing is left to archive'}`);
      if (pending > 0) {
        this.lastFailure.set(chatId, { at: this.now(), reason });
        this.resetTimer(chatId, delay);
      }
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
      this.recorded.delete(chatId);
      return;
    }
    this.buffers.set(chatId, remaining);
    this.resetTimer(chatId);
  }
}
