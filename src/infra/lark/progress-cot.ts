import type { ProgressHandle, ProgressStep, ProgressView } from '../../app/progress-reporter.js';
import { withoutMentionAll } from './outbound-mentions.js';

/**
 * Progress as Feishu's own "thinking" bubble: a message that shows a run's steps as they happen and
 * folds away when the run is over. It is fed with events (a run started, a tool call started, …)
 * through `im/v1/message_cot`.
 *
 * That interface is not in Feishu's public documentation, and not every tenant or app may call it.
 * The requests made here are the ones other open-source bridges make. Nothing depends on it: when
 * the bubble cannot be created, `open` resolves with null and progress is shown another way.
 */

/** What of the Feishu client is used: its plain request. */
export interface ProgressCotClient {
  request(req: { method: string; url: string; params?: Record<string, unknown>; data?: unknown }): Promise<unknown>;
}

const COT_URL = '/open-apis/im/v1/message_cot';
const MESSAGES_URL = '/open-apis/im/v1/messages';
/** A request that takes longer is given up: progress must not hold a turn back. */
const API_TIMEOUT_MS = 8_000;
/**
 * Creating the bubble gets much longer. While that request is unanswered nobody knows whether a
 * bubble will appear, and whatever is put up in its place meanwhile ends as a second progress
 * message next to it. On a slow connection the answer was seen to take 7 seconds. Nothing but the
 * progress waits for it: the turn runs on.
 */
const CREATE_TIMEOUT_MS = 20_000;
/** A creation that took this long is noted in the log: it is why progress appeared late. */
const SLOW_CREATE_MS = 5_000;
/** After the platform refused to create bubbles, or did not answer, it is not asked again for this long. */
const RETRY_AFTER_MS = 10 * 60_000;
/**
 * This many refused creations in a row are taken to mean that the app may not use the interface.
 * One alone may be about its own message (a question that was withdrawn meanwhile). The same number
 * of creations in a row that got no answer in time: the interface is not usable for now, and no
 * further turn waits for it.
 */
const REFUSALS_BEFORE_PAUSE = 2;
/** Tool calls written at once. A turn that ran more since the last write shows the latest; the rest are counted, not listed. */
const MAX_CALLS_PER_WRITE = 15;
/** A closing that failed is tried once more after this long. */
const CLOSE_RETRY_DELAY_MS = 1_000;
/** How long a shutdown waits for open bubbles to be closed. */
const SHUTDOWN_WAIT_MS = 3_000;
/** One write takes at most this many events. */
const MAX_EVENTS_PER_WRITE = 50;
/** What an event carries is a JSON string of at most this many characters. */
const MAX_CONTENT_CHARS = 4096;
/** A step's line in the bubble. */
const MAX_TITLE_CHARS = 200;
/** Bubbles kept track of; a turn that never closed its bubble is forgotten after this many others. */
const MAX_BUBBLES = 500;
const HANDLE_PREFIX = 'cot:';

interface CotEvent {
  event_type: string;
  content: string;
  timestamp: number;
}

interface Bubble {
  cotId: string;
  messageId: string;
  /** The line the steps hang under. */
  headId: string;
  /** What the run was started as; it is finished under the same two ids. */
  threadId: string;
  runId: string;
  /** Tool calls Feishu has taken so far, the ones no longer listed in a view included. */
  sent: number;
  /** The tool call Feishu has as started and not settled yet: the step that is running. */
  open: string | null;
  /** The closing was written, or is being written: nothing may follow it. */
  ended: boolean;
}

interface ApiFailure { platformCode?: number; status?: number }

function failureOf(err: unknown): ApiFailure {
  const response = (err as { response?: { status?: unknown; data?: { code?: unknown } } })?.response;
  return {
    ...(typeof response?.data?.code === 'number' ? { platformCode: response.data.code } : {}),
    ...(typeof response?.status === 'number' ? { status: response.status } : {}),
  };
}

/** What an API error says, without anything that could be a credential: the platform's code or the HTTP status. */
function reason(err: unknown): string {
  const { platformCode, status } = failureOf(err);
  if (platformCode !== undefined) return `code ${platformCode}`;
  if (status !== undefined) return `HTTP ${status}`;
  return err instanceof Error ? (err.message === 'timed out' ? 'timed out' : err.name) : 'unknown error';
}

/** The platform answered and said no, for a reason that will still hold a moment later. A dropped connection, a timeout, a rate limit or a server error is not that. */
function isRefusal(err: unknown): boolean {
  const { platformCode, status } = failureOf(err);
  if (status === 429 || (status !== undefined && status >= 500)) return false;
  return platformCode !== undefined || status === 400 || status === 401 || status === 403 || status === 404;
}

/** The picture a step gets, by what kind of tool its name says it is. */
function iconOf(name: string): string {
  const n = name.toLowerCase();
  if (/task|todo|plan/.test(n)) return 'task';
  if (/bash|shell|command|(^|[^a-z])exec([^a-z]|$)/.test(n)) return 'bash';
  if (/write|edit|patch/.test(n)) return 'write';
  if (/read|view|notebook/.test(n)) return 'read';
  if (/grep|glob|search|fetch|find/.test(n)) return 'search';
  return 'default';
}

function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

const titleOf = (step: ProgressStep): string => clip(step.detail ? `${step.name} · ${step.detail}` : step.name, MAX_TITLE_CHARS);

/** The last `count` tool calls of a view, oldest first. A step that ran several times in a row is that many calls. */
function latestCalls(view: ProgressView, count: number): ProgressStep[] {
  const calls: ProgressStep[] = [];
  for (let i = view.steps.length - 1; i >= 0 && calls.length < count; i--) {
    const step = view.steps[i]!;
    for (let n = 0; n < step.count && calls.length < count; n++) calls.unshift(step);
  }
  return calls;
}

export class ProgressCot {
  private readonly client: () => ProgressCotClient;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly apiTimeoutMs: number;
  private readonly createTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly bubbles = new Map<string, Bubble>();
  /** Creating bubbles is not attempted before this time. */
  private pausedUntil = 0;
  /** Creations in a row that gave no bubble because the platform refused or did not answer in time. */
  private refusals = 0;
  /** Closings that are under way. */
  private readonly closing = new Set<Promise<void>>();
  /** The timestamp of the last event: the client orders events by it, so no two may share one. */
  private lastStamp = 0;

  constructor(deps: {
    client: () => ProgressCotClient;
    log?: (line: string) => void;
    now?: () => number;
    apiTimeoutMs?: number;
    createTimeoutMs?: number;
    retryDelayMs?: number;
  }) {
    this.client = deps.client;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.apiTimeoutMs = deps.apiTimeoutMs ?? API_TIMEOUT_MS;
    this.createTimeoutMs = deps.createTimeoutMs ?? CREATE_TIMEOUT_MS;
    this.retryDelayMs = deps.retryDelayMs ?? CLOSE_RETRY_DELAY_MS;
  }

  /**
   * Puts the bubble up as a reply to `reply_to`; with a `thread_id`, inside that topic. Resolves with
   * its handle, or null when no bubble is on screen and progress should be shown another way. Never throws.
   */
  async open(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null> {
    if (this.now() < this.pausedUntil) return null;
    let bubble: Bubble;
    const askedAt = this.now();
    // Kept apart from the wait for it: a bubble that is created after the wait was given up has to go.
    const creating = this.request('POST', COT_URL, {
      params: { receive_id_type: 'chat_id' },
      data: {
        receive_id: target.chat_id,
        ...(target.reply_to ? { origin_message_id: target.reply_to } : {}),
        ...(target.reply_to && target.thread_id ? { reply_in_thread: true } : {}),
      },
    }).then((response) => {
      const data = (response as { data?: { cot_id?: unknown; message_id?: unknown } })?.data;
      if (typeof data?.cot_id !== 'string' || !data.cot_id || typeof data.message_id !== 'string' || !data.message_id) throw new Error('no bubble id');
      return { cotId: data.cot_id, messageId: data.message_id };
    });
    try {
      const { cotId, messageId } = await this.within(creating, this.createTimeoutMs);
      bubble = { cotId, messageId, headId: `head-${cotId}`, threadId: target.chat_id, runId: target.reply_to ?? cotId, sent: 0, open: null, ended: false };
      this.refusals = 0;
      const took = this.now() - askedAt;
      if (took >= SLOW_CREATE_MS) this.log(`[progress] the thinking bubble took ${Math.round(took / 1000)}s to create; progress appeared that much later`);
    } catch (err) {
      const unanswered = err instanceof Error && err.message === 'timed out';
      // By now something else shows this turn's progress: a bubble that still comes would be a second one.
      if (unanswered) void creating.then((late) => this.discard(late)).catch(() => {});
      const refused = isRefusal(err);
      const { status } = failureOf(err);
      if (refused || unanswered) this.refusals++;
      if ((refused || unanswered) && (status === 401 || status === 403 || this.refusals >= REFUSALS_BEFORE_PAUSE)) {
        this.refusals = 0;
        this.pausedUntil = this.now() + RETRY_AFTER_MS;
        this.log(`[progress] the thinking bubble could not be created (${reason(err)}); for the next ${RETRY_AFTER_MS / 60_000} minutes progress is shown another way.${refused ? ' The interface behind it (message_cot) is not open to every tenant and app.' : ''}`);
      } else {
        this.log(`[progress] the thinking bubble could not be created (${reason(err)}); this turn's progress is shown another way`);
      }
      return null;
    }
    try {
      // In this order: events are stamped as they are made, and the client sorts by the stamp.
      const head = [
        this.event('RUN_STARTED', { threadId: bubble.threadId, runId: bubble.runId }),
        this.event('REASONING_START', { messageId: bubble.headId }),
        // Who is at work, and no state: the line stays in the bubble after the turn, under a title that says "completed".
        ...this.line(bubble.headId, view.label ?? 'Working'),
      ];
      const steps = this.plan(bubble, view);
      await this.write(bubble, [...head, ...steps.events]);
      this.commit(bubble, steps);
    } catch (err) {
      // An empty bubble above the card that replaces it would mislead, whether it goes on "thinking" or says it failed.
      this.log(`[progress] the thinking bubble could not be written to (${reason(err)}); this turn's progress is shown another way`);
      await this.discard(bubble);
      return null;
    }
    const id = `${HANDLE_PREFIX}${bubble.cotId}`;
    this.bubbles.set(id, bubble);
    this.forgetOldest();
    // Nothing in a bubble moves without a new step: it is not rewritten just to move a clock.
    return { id, unlimited: true, stepsOnly: true };
  }

  /** Adds what the view has that the bubble does not, and closes the bubble with the last view. Throws when that could not be written. */
  async update(id: string, view: ProgressView): Promise<void> {
    const bubble = this.bubbles.get(id);
    if (!bubble) throw new Error('unknown thinking bubble');
    if (bubble.ended) return;
    if (!view.ended) {
      const steps = this.plan(bubble, view);
      if (steps.events.length === 0) return;
      await this.write(bubble, steps.events);
      this.commit(bubble, steps);
      return;
    }
    // Kept, as ended: a write that was held up and arrives after the closing is then left out.
    bubble.ended = true;
    const closing = this.close(bubble, view);
    // Known while it runs, so that a shutdown can wait for it.
    this.closing.add(closing);
    try {
      await closing;
    } finally {
      this.closing.delete(closing);
    }
  }

  private async close(bubble: Bubble, view: ProgressView): Promise<void> {
    // A turn the user stopped did not fail: its bubble is finished like any other, and its last line
    // says that it was stopped. Only a turn that failed closes as an error.
    const done = view.end !== 'failed';
    // First the steps that are still missing, on their own: when that write fails, the closing
    // below still settles what the bubble really holds.
    let missed: unknown;
    const steps = this.plan(bubble, view);
    if (steps.events.length > 0) {
      try {
        await this.write(bubble, steps.events);
        this.commit(bubble, steps);
      } catch (err) {
        missed = err;
      }
    }
    try {
      await this.write(bubble, [
        ...this.settle(bubble.open),
        ...this.line(`end-${bubble.cotId}`, view.status),
        this.event('REASONING_END', { messageId: bubble.headId }),
        // A finished run closes the bubble by itself, as completed.
        ...(done ? [this.event('RUN_FINISHED', { threadId: bubble.threadId, runId: bubble.runId, status: 'done' })] : []),
      ]);
      bubble.open = null;
    } catch (err) {
      // The bubble must not go on "thinking" above a finished answer.
      await this.closeForSure(bubble, done ? 'done' : 'error');
      throw err;
    }
    if (!done) await this.closeForSure(bubble, 'error');
    // Reported, but the bubble is closed: its own events finished the run.
    if (missed) throw missed;
  }

  /**
   * For when the connector stops: waits for the closings that are under way and closes every bubble
   * that is still open, as interrupted. A bubble nobody closes goes on showing as running, with a
   * stop button that stops nothing. Never throws, and takes no longer than `timeoutMs`.
   */
  async shutdown(timeoutMs = SHUTDOWN_WAIT_MS): Promise<void> {
    const work: Array<Promise<unknown>> = [...this.closing];
    for (const bubble of this.bubbles.values()) {
      if (bubble.ended) continue;
      bubble.ended = true;
      work.push(this.closeForSure(bubble, 'error'));
    }
    if (work.length === 0) return;
    await this.within(Promise.allSettled(work), timeoutMs).catch(() => {});
  }

  /**
   * The events for the tool calls of a view that Feishu does not have yet, and what the bubble holds
   * once they are written. Nothing is counted as written before it is: see `commit`. A call keeps
   * its id however often its write is repeated. The call that is running stays open.
   */
  private plan(bubble: Bubble, view: ProgressView): { events: CotEvent[]; sent: number; open: string | null } {
    const total = view.omitted + view.steps.reduce((sum, step) => sum + step.count, 0);
    const calls = latestCalls(view, Math.min(total - bubble.sent, MAX_CALLS_PER_WRITE));
    if (calls.length === 0) return { events: [], sent: bubble.sent, open: bubble.open };
    const events: CotEvent[] = [];
    let open = bubble.open;
    calls.forEach((step, i) => {
      events.push(...this.settle(open));
      // Numbered from the end: what is not listed any more, or was too much for one write, keeps its number unused.
      const toolCallId = `step-${bubble.cotId}-${total - calls.length + i + 1}`;
      events.push(
        this.event('TOOL_CALL_START', { toolCallId, icon: iconOf(step.name), title: titleOf(step), toolCallName: step.name, parentMessageId: bubble.headId }),
        this.event('TOOL_CALL_END', { toolCallId }),
      );
      open = toolCallId;
    });
    return { events, sent: total, open };
  }

  private commit(bubble: Bubble, written: { sent: number; open: string | null }): void {
    bubble.sent = written.sent;
    bubble.open = written.open;
  }

  /** A bubble that is still open is not forgotten for one that was closed. */
  private forgetOldest(): void {
    while (this.bubbles.size > MAX_BUBBLES) {
      let victim: string | undefined;
      for (const [id, bubble] of this.bubbles) {
        if (bubble.ended) { victim = id; break; }
      }
      this.bubbles.delete(victim ?? (this.bubbles.keys().next().value as string));
    }
  }

  /** Marks a step that was started as done. */
  private settle(toolCallId: string | null): CotEvent[] {
    if (!toolCallId) return [];
    return [this.event('TOOL_CALL_RESULT', { messageId: `result-${toolCallId}`, toolCallId, role: 'tool', content: JSON.stringify({ type: 'text', text: 'done' }) })];
  }

  /** One line of text in the bubble. */
  private line(messageId: string, text: string): CotEvent[] {
    return [
      this.event('REASONING_MESSAGE_START', { messageId, role: 'reasoning' }),
      this.event('REASONING_MESSAGE_CONTENT', { messageId, delta: clip(text, MAX_TITLE_CHARS) }),
      this.event('REASONING_MESSAGE_END', { messageId }),
    ];
  }

  private event(type: string, content: Record<string, unknown>): CotEvent {
    let json = JSON.stringify(content);
    if (json.length > MAX_CONTENT_CHARS) json = JSON.stringify({ ...content, ...(typeof content.title === 'string' ? { title: clip(content.title, 40) } : {}) });
    this.lastStamp = Math.max(this.now(), this.lastStamp + 1);
    return { event_type: type, content: json, timestamp: this.lastStamp };
  }

  private async write(bubble: Bubble, events: CotEvent[]): Promise<void> {
    for (let i = 0; i < events.length; i += MAX_EVENTS_PER_WRITE) {
      await this.call('PUT', COT_URL, { data: { cot_id: bubble.cotId, message_id: bubble.messageId, events: events.slice(i, i + MAX_EVENTS_PER_WRITE) } });
    }
  }

  /** Closes a bubble whose run did not finish by its own events. */
  private async complete(bubble: { cotId: string; messageId: string }, how: 'done' | 'error'): Promise<void> {
    await this.call('POST', `${COT_URL}/complete/${encodeURIComponent(bubble.cotId)}`, { params: { message_id: bubble.messageId, reason: how } });
  }

  /**
   * Takes a bubble off the screen that shows nothing and that something else stands in for: its
   * message is withdrawn. When that cannot be done it is closed, so that it at least stops showing
   * as running. Never throws.
   */
  private async discard(bubble: { cotId: string; messageId: string }): Promise<void> {
    try {
      await this.call('DELETE', `${MESSAGES_URL}/${encodeURIComponent(bubble.messageId)}`, {});
    } catch (err) {
      // Said in the log: this is how a chat comes to show a bubble that failed next to the progress that took its place.
      this.log(`[progress] a thinking bubble that is not used could not be withdrawn (${reason(err)}); it is closed and stays in the chat`);
      await this.closeForSure(bubble, 'error');
    }
  }

  /** `complete`, tried a second time when the first fails. Never throws: there is nothing left to do then. */
  private async closeForSure(bubble: { cotId: string; messageId: string }, how: 'done' | 'error'): Promise<void> {
    try {
      await this.complete(bubble, how);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      await this.complete(bubble, how).catch((err) => this.log(`[progress] a thinking bubble could not be closed (${reason(err)}); it may go on showing as running`));
    }
  }

  /** One request. An answer that carries an error code is a failure like a refused request. */
  private async request(method: string, url: string, rest: { params?: Record<string, unknown>; data?: unknown }): Promise<unknown> {
    // The bubble does not go through the transport, so what it shows is checked here: a step's text is the
    // agent's, and must not notify everyone in the chat.
    const response = await this.client().request({ method, url, ...withoutMentionAll(rest) }) as { code?: unknown } | undefined;
    if (response && typeof response.code === 'number' && response.code !== 0) {
      throw Object.assign(new Error('the interface answered with an error code'), { response: { data: { code: response.code } } });
    }
    return response;
  }

  /** What `pending` resolves with, unless it takes longer than `ms`. */
  private async within<T>(pending: Promise<T>, ms: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), ms); }),
    ]).finally(() => clearTimeout(timer));
  }

  /** One request, given up after the time limit. */
  private call(method: string, url: string, rest: { params?: Record<string, unknown>; data?: unknown }): Promise<unknown> {
    return this.within(this.request(method, url, rest), this.apiTimeoutMs);
  }
}
