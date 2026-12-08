import type { AgentEvent } from '../ports/agent.js';

export interface ProgressReporterOptions {
  /** No progress message before the turn has run this long. */
  firstDelayMs: number;
  /** How many times the progress message may be written while the turn runs, the first send included. 0 disables. */
  maxUpdates: number;
  /** Gap between the first two writes. Each later gap is longer, see GAP_GROWTH. */
  minIntervalMs: number;
  /** Sends the progress message. Resolves with its id, or null when it cannot be rewritten later. */
  send: (text: string) => Promise<string | null>;
  /** Rewrites the progress message in place. */
  edit: (messageId: string, text: string) => Promise<void>;
  /** How long `finish()` lets the answer wait for the closing line. */
  closeTimeoutMs?: number;
  /** A send or rewrite that takes longer than this is given up. */
  writeTimeoutMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type ProgressEnd = 'done' | 'stopped' | 'failed';

/**
 * A message can only be rewritten a limited number of times, so the writes are spread out:
 * each gap is this much longer than the one before. Early steps show up quickly, and a long
 * turn still has writes left near its end.
 */
const GAP_GROWTH = 1.3;
/** Step lines shown; older ones are only counted. */
const VISIBLE_LINES = 6;
const CLOSE_TIMEOUT_MS = 2_000;
const WRITE_TIMEOUT_MS = 10_000;
const END_WORDS: Record<ProgressEnd, string> = { done: '已完成', stopped: '已停止', failed: '未完成' };

function duration(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分 ${seconds % 60} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/**
 * Shows the steps of a long turn in one message: sent once, then rewritten in place as the agent
 * starts further tool calls, and closed with one line when the turn ends.
 * The channel core produces it itself, so every agent gets the same behaviour.
 */
export class ProgressReporter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private startedAt: number | null = null;
  private lastWrittenAt: number | null = null;
  private written = 0;
  /** Tool calls in order; the same tool several times in a row is one entry. */
  private readonly steps: Array<{ name: string; count: number }> = [];
  private total = 0;
  /** Steps were added since the last write. */
  private dirty = false;
  private timer: unknown = null;
  private stopped = false;
  /** Set once the message is out and can be rewritten. Stays null when no id came back. */
  /** Which agent and model is at work, when known: shown in the first line. */
  private label: string | null = null;
  private messageId: string | null = null;
  /** The first send failed or cannot be followed up: nothing more is written. */
  private dead = false;
  /** A rewrite failed. The step list is left as it is; the closing line is still attempted. */
  private stale = false;
  /** Writes run one after another so a rewrite never overtakes the send it depends on. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly opts: ProgressReporterOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  start(): void {
    this.startedAt = this.now();
  }

  /** Who is at work, e.g. `agent:model`. May change once the agent reports the model it really runs on; shown from the next write. */
  setLabel(label: string): void {
    this.label = label;
  }

  /** Ends the updates and leaves the message as it is. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  /**
   * Ends the updates and, when a progress message is on screen, rewrites it as one closing line.
   * Never rejects, and resolves after `closeTimeoutMs` at the latest: the answer comes after this
   * and must not be held back by a slow write.
   */
  finish(end: ProgressEnd): Promise<void> {
    if (!this.stopped) {
      this.stop();
      const elapsed = this.startedAt === null ? 0 : this.now() - this.startedAt;
      const text = [END_WORDS[end], ...(this.label ? [this.label] : []), `共 ${this.total} 步`, `用时 ${duration(elapsed)}`].join(' · ');
      // Decided when its turn in the queue comes: the send may still be on its way.
      this.enqueue(async () => {
        if (this.messageId !== null) await this.opts.edit(this.messageId, text);
      }, 'close');
    }
    if (this.written === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = this.setTimer(resolve, this.opts.closeTimeoutMs ?? CLOSE_TIMEOUT_MS);
      void this.queue.then(() => {
        this.clearTimer(timer);
        resolve();
      });
    });
  }

  onEvent(event: AgentEvent): void {
    if (this.stopped || event.kind !== 'tool' || event.phase !== 'start') return;
    const last = this.steps.at(-1);
    if (last && last.name === event.name) last.count++;
    else this.steps.push({ name: event.name, count: 1 });
    this.total++;
    this.dirty = true;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.dead || this.stale || this.startedAt === null || !this.dirty || this.written >= this.opts.maxUpdates) return;
    const gap = Math.round(this.opts.minIntervalMs * GAP_GROWTH ** Math.max(0, this.written - 1));
    const dueAt = Math.max(
      this.startedAt + this.opts.firstDelayMs,
      this.lastWrittenAt === null ? 0 : this.lastWrittenAt + gap,
    );
    const wait = dueAt - this.now();
    if (wait <= 0) {
      this.write();
      return;
    }
    if (this.timer !== null) return; // already waiting; the steps so far are picked up when it fires
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.schedule();
    }, wait);
  }

  private write(): void {
    const text = this.render();
    const first = this.written === 0;
    this.dirty = false;
    this.written++;
    this.lastWrittenAt = this.now();
    if (first) {
      this.enqueue(async () => {
        this.messageId = await this.opts.send(text);
        if (this.messageId === null) this.dead = true;
      }, 'send');
    } else {
      this.enqueue(async () => {
        if (this.messageId !== null && !this.stale) await this.opts.edit(this.messageId, text);
      }, 'update');
    }
  }

  /** Progress is best-effort: a failed or hanging write never disturbs the turn and is not repeated. */
  private enqueue(task: () => Promise<void>, kind: 'send' | 'update' | 'close'): void {
    this.queue = this.queue.then(() => new Promise<void>((resolve) => {
      let settled = false;
      const settle = (failed: boolean): void => {
        if (settled) return;
        settled = true;
        this.clearTimer(timer);
        if (failed && kind === 'send') this.dead = true;
        if (failed && kind === 'update') this.stale = true;
        resolve();
      };
      const timer = this.setTimer(() => settle(true), this.opts.writeTimeoutMs ?? WRITE_TIMEOUT_MS);
      task().then(() => settle(false), () => settle(true));
    }));
  }

  private render(): string {
    const shown = this.steps.slice(-VISIBLE_LINES);
    const hidden = this.total - shown.reduce((sum, step) => sum + step.count, 0);
    return [
      ['处理中', ...(this.label ? [this.label] : []), `已执行 ${this.total} 步`].join(' · '),
      ...(hidden > 0 ? [`（更早的 ${hidden} 步已省略）`] : []),
      ...shown.map((step) => (step.count > 1 ? `· ${step.name} ×${step.count}` : `· ${step.name}`)),
    ].join('\n');
  }
}
