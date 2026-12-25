import type { ProgressHandle, ProgressStep, ProgressView } from '../../app/progress-reporter.js';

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
/** A request that takes longer is given up: progress must not hold a turn back. */
const API_TIMEOUT_MS = 8_000;
/** After the platform refused to create a bubble, it is not asked again for this long. */
const RETRY_AFTER_MS = 10 * 60_000;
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
  /** Tool calls sent so far, the ones no longer listed in a view included. */
  sent: number;
  /** The tool call that was started and not settled yet: the step that is running. */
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
  private readonly bubbles = new Map<string, Bubble>();
  /** Creating bubbles is not attempted before this time. */
  private pausedUntil = 0;
  /** The timestamp of the last event: the client orders events by it, so no two may share one. */
  private lastStamp = 0;

  constructor(deps: {
    client: () => ProgressCotClient;
    log?: (line: string) => void;
    now?: () => number;
    apiTimeoutMs?: number;
  }) {
    this.client = deps.client;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.apiTimeoutMs = deps.apiTimeoutMs ?? API_TIMEOUT_MS;
  }

  /**
   * Puts the bubble up as a reply to `reply_to`; with a `thread_id`, inside that topic. Resolves with
   * its handle, or null when no bubble is on screen and progress should be shown another way. Never throws.
   */
  async open(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null> {
    if (this.now() < this.pausedUntil) return null;
    let bubble: Bubble;
    try {
      const response = await this.call('POST', COT_URL, {
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: target.chat_id,
          ...(target.reply_to ? { origin_message_id: target.reply_to } : {}),
          ...(target.reply_to && target.thread_id ? { reply_in_thread: true } : {}),
        },
      }) as { data?: { cot_id?: unknown; message_id?: unknown } };
      const cotId = response?.data?.cot_id;
      const messageId = response?.data?.message_id;
      if (typeof cotId !== 'string' || !cotId || typeof messageId !== 'string' || !messageId) throw new Error('no bubble id');
      bubble = { cotId, messageId, headId: `head-${cotId}`, sent: 0, open: null, ended: false };
    } catch (err) {
      if (isRefusal(err)) {
        this.pausedUntil = this.now() + RETRY_AFTER_MS;
        this.log(`[progress] the thinking bubble could not be created (${reason(err)}); for the next ${RETRY_AFTER_MS / 60_000} minutes progress is shown another way. The interface behind it (message_cot) is not open to every tenant and app.`);
      } else {
        this.log(`[progress] the thinking bubble could not be created (${reason(err)}); this turn's progress is shown another way`);
      }
      return null;
    }
    try {
      await this.write(bubble, [
        this.event('RUN_STARTED', { threadId: target.chat_id, runId: target.reply_to ?? bubble.cotId }),
        this.event('REASONING_START', { messageId: bubble.headId }),
        ...this.line(bubble.headId, view.label ? `Working · ${view.label}` : 'Working'),
        ...this.newSteps(bubble, view),
      ]);
    } catch (err) {
      // An empty bubble that goes on "thinking" above the card that replaces it would mislead.
      this.log(`[progress] the thinking bubble could not be written to (${reason(err)}); this turn's progress is shown another way`);
      await this.complete(bubble, 'error').catch(() => {});
      return null;
    }
    const id = `${HANDLE_PREFIX}${bubble.cotId}`;
    this.bubbles.set(id, bubble);
    while (this.bubbles.size > MAX_BUBBLES) this.bubbles.delete(this.bubbles.keys().next().value as string);
    return { id, unlimited: true };
  }

  /** Adds what the view has that the bubble does not, and closes the bubble with the last view. Throws when that could not be written. */
  async update(id: string, view: ProgressView): Promise<void> {
    const bubble = this.bubbles.get(id);
    if (!bubble) throw new Error('unknown thinking bubble');
    if (bubble.ended) return;
    if (!view.ended) {
      const events = this.newSteps(bubble, view);
      if (events.length > 0) await this.write(bubble, events);
      return;
    }
    // Kept, as ended: a write that was held up and arrives after the closing is then left out.
    bubble.ended = true;
    const done = (view.end ?? 'done') === 'done';
    try {
      await this.write(bubble, [
        ...this.newSteps(bubble, view),
        ...this.settle(bubble),
        ...this.line(`end-${bubble.cotId}`, view.status),
        this.event('REASONING_END', { messageId: bubble.headId }),
        // A finished run closes the bubble by itself, as completed.
        ...(done ? [this.event('RUN_FINISHED', { threadId: bubble.cotId, runId: bubble.cotId, status: 'done' })] : []),
      ]);
    } catch (err) {
      // The bubble must not go on "thinking" above a finished answer.
      await this.complete(bubble, done ? 'done' : 'error');
      throw err;
    }
    if (!done) await this.complete(bubble, 'error');
  }

  /** The events for the tool calls of a view that were not sent yet. The call that is running stays open. */
  private newSteps(bubble: Bubble, view: ProgressView): CotEvent[] {
    const total = view.omitted + view.steps.reduce((sum, step) => sum + step.count, 0);
    const calls = latestCalls(view, total - bubble.sent);
    if (calls.length === 0) return [];
    const events: CotEvent[] = [];
    for (const step of calls) {
      events.push(...this.settle(bubble));
      const toolCallId = `step-${bubble.cotId}-${++bubble.sent}`;
      events.push(
        this.event('TOOL_CALL_START', { toolCallId, icon: iconOf(step.name), title: titleOf(step), toolCallName: step.name, parentMessageId: bubble.headId }),
        this.event('TOOL_CALL_END', { toolCallId }),
      );
      bubble.open = toolCallId;
    }
    // What was not listed any more when it would have been sent is counted as sent: it cannot be told what it was.
    bubble.sent = total;
    return events;
  }

  /** Marks the running step as done. */
  private settle(bubble: Bubble): CotEvent[] {
    if (!bubble.open) return [];
    const toolCallId = bubble.open;
    bubble.open = null;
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
  private async complete(bubble: Bubble, how: 'done' | 'error'): Promise<void> {
    await this.call('POST', `${COT_URL}/complete/${encodeURIComponent(bubble.cotId)}`, { params: { message_id: bubble.messageId, reason: how } });
  }

  /** One request, given up after the time limit. An answer that carries an error code is a failure like a refused request. */
  private async call(method: string, url: string, rest: { params?: Record<string, unknown>; data?: unknown }): Promise<unknown> {
    let timer: NodeJS.Timeout | undefined;
    const response = await Promise.race([
      this.client().request({ method, url, ...rest }),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), this.apiTimeoutMs); }),
    ]).finally(() => clearTimeout(timer)) as { code?: unknown } | undefined;
    if (response && typeof response.code === 'number' && response.code !== 0) {
      throw Object.assign(new Error('the interface answered with an error code'), { response: { data: { code: response.code } } });
    }
    return response;
  }
}
