import type { AgentEvent } from '../ports/agent.js';

/** One line of the step list: a tool, how often it ran in a row, and for a single call what it was run on. */
export interface ProgressStep {
  name: string;
  count: number;
  detail?: string;
}

/** What a progress message shows at one moment. How it is drawn is the surface's business. */
export interface ProgressView {
  /** The status line: state, who is at work while running, number of steps, time taken. */
  status: string;
  /** Who is at work, e.g. `agent:model`, when known. */
  label: string | null;
  /** The latest steps, oldest first. */
  steps: ProgressStep[];
  /** How many earlier steps are not in `steps`. */
  omitted: number;
  /** The turn is over: this is the last view. */
  ended: boolean;
  /** How the turn ended, in the last view. */
  end?: ProgressEnd;
}

/** A progress message that is on screen. */
export interface ProgressHandle {
  id: string;
  /**
   * The surface takes any number of rewrites (a card), so it is kept current. One that takes only a
   * few (a text message, edited at most 20 times) has its writes spread out instead.
   */
  unlimited: boolean;
  /**
   * The surface shows steps and no clock: it is written when there is a new step and at the end,
   * not in between to move the time on.
   */
  stepsOnly?: boolean;
}

export interface ProgressReporterOptions {
  /** No progress message before the turn has run this long. */
  firstDelayMs: number;
  /** How many times a surface with few rewrites may be written while the turn runs, the first send included. 0 disables progress altogether. */
  maxUpdates: number;
  /** On a surface with few rewrites: the gap between the first two writes. Each later gap is longer, see GAP_GROWTH. */
  minIntervalMs: number;
  /** Puts the progress message on screen. Resolves with its handle, or null when it cannot be rewritten later. */
  send: (view: ProgressView) => Promise<ProgressHandle | null>;
  /** Rewrites the progress message in place. */
  edit: (id: string, view: ProgressView) => Promise<void>;
  /**
   * Given when a step may show what it was run on: turns the detail an adapter passed on into what
   * is shown (secrets taken out, shortened), or '' to show none. `kind` is 'command' when the detail
   * is a shell command. Without this only tool names are shown.
   */
  detailOf?: (detail: string, kind: 'command' | undefined) => string;
  /** How long `finish()` lets the answer wait for the closing view. */
  closeTimeoutMs?: number;
  /** A send or rewrite that takes longer than this is given up. */
  writeTimeoutMs?: number;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export type ProgressEnd = 'done' | 'stopped' | 'failed';

/**
 * A text message can only be rewritten a limited number of times, so its writes are spread out:
 * each gap is this much longer than the one before. Early steps show up quickly, and a long
 * turn still has writes left near its end.
 */
const GAP_GROWTH = 1.3;
/** On an unlimited surface: new steps are written at most this often, so a burst is one write. */
const UNLIMITED_GAP_MS = 3_000;
/** On an unlimited surface: with no new step, the view is still rewritten this often, to move the clock. */
const HEARTBEAT_MS = 10_000;
/** Even an unlimited surface is not rewritten for ever by a turn that never ends. */
const MAX_UNLIMITED_WRITES = 500;
/** Step lines kept; older ones are only counted. */
const MAX_STEPS = 60;
/** Step lines a text message shows. */
const TEXT_VISIBLE_LINES = 6;
const CLOSE_TIMEOUT_MS = 2_000;
const WRITE_TIMEOUT_MS = 10_000;
const END_WORDS: Record<ProgressEnd, string> = { done: 'Completed', stopped: 'Stopped', failed: 'Failed' };
/** A tool's name is shown as the agent gave it, but as one line of at most this many characters. */
const MAX_NAME_CHARS = 40;

function tidyName(name: string): string {
  const line = name.replace(/[\p{Cc}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const chars = [...line];
  if (chars.length === 0) return 'tool';
  return chars.length <= MAX_NAME_CHARS ? line : `${chars.slice(0, MAX_NAME_CHARS - 1).join('')}…`;
}

const stepCount = (n: number): string => (n === 1 ? '1step' : `${n}steps`);
const seconds = (ms: number): string => `⏱️${Math.round(ms / 1000)}s`;

/**
 * The view as a text message: the status line and the last few steps by name. Once the turn is
 * over it is one line, with who answered at its end: a text message has nowhere to fold the steps away.
 */
export function renderProgressText(view: ProgressView): string {
  if (view.ended) return view.label ? `${view.status} · ${view.label}` : view.status;
  // By name only: calls of the same tool in a row are one line, whether or not they carry a detail.
  const lines: Array<{ name: string; count: number }> = [];
  for (const step of view.steps) {
    const last = lines.at(-1);
    if (last && last.name === step.name) last.count += step.count;
    else lines.push({ name: step.name, count: step.count });
  }
  const shown = lines.slice(-TEXT_VISIBLE_LINES);
  const hidden = view.omitted + lines.slice(0, -TEXT_VISIBLE_LINES).reduce((sum, step) => sum + step.count, 0);
  return [
    view.status,
    ...(hidden > 0 ? [`(${hidden} earlier steps not shown)`] : []),
    ...shown.map((step) => (step.count > 1 ? `· ${step.name} ×${step.count}` : `· ${step.name}`)),
  ].join('\n');
}

/**
 * Shows the steps of a long turn in one message: put on screen once, then rewritten in place as the
 * agent starts further tool calls, and closed when the turn ends.
 * The channel core produces it itself, so every agent gets the same behaviour.
 */
export class ProgressReporter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private startedAt: number | null = null;
  private lastWrittenAt: number | null = null;
  private written = 0;
  /** Tool calls in order. Calls in a row that show the same are one entry. */
  private steps: ProgressStep[] = [];
  /** Steps no longer in `steps`. */
  private omitted = 0;
  private total = 0;
  /** Steps were added since the last write. */
  private dirty = false;
  private timer: unknown = null;
  private stopped = false;
  /** Which agent and model is at work, when known. */
  private label: string | null = null;
  /** Set once the message is on screen and can be rewritten. Stays null when no handle came back. */
  private handle: ProgressHandle | null = null;
  /** The first send failed or cannot be followed up: nothing more is written. */
  private dead = false;
  /** A rewrite failed. The step list is left as it is; the closing view is still attempted. */
  private stale = false;
  /** Writes run one after another so a rewrite never overtakes the send it depends on. */
  private queue: Promise<void> = Promise.resolve();
  /** The closing view, once the turn is over. */
  private finalView: ProgressView | null = null;
  /** The closing view was written, or its write is under way. */
  private closed = false;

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
    this.cancelTimer();
  }

  /**
   * Ends the updates and, when a progress message is on screen, rewrites it with the closing view.
   * Never rejects, and resolves after `closeTimeoutMs` at the latest: the answer comes after this
   * and must not be held back by a slow write.
   */
  finish(end: ProgressEnd): Promise<void> {
    if (!this.stopped) {
      this.stop();
      this.finalView = this.view(end);
      // Decided when its turn in the queue comes: the send may still be on its way.
      this.enqueue(() => this.close(), 'close');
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

  /** Writes the closing view, once: when the message is on screen, and only if the turn is over. */
  private async close(): Promise<void> {
    if (this.handle === null || this.finalView === null || this.closed) return;
    this.closed = true;
    await this.opts.edit(this.handle.id, this.finalView);
  }

  onEvent(event: AgentEvent): void {
    if (this.stopped || event.kind !== 'tool' || event.phase !== 'start') return;
    const name = tidyName(event.name);
    const detail = event.detail && this.opts.detailOf ? this.opts.detailOf(event.detail, event.detailKind) : '';
    const last = this.steps.at(-1);
    // The same thing again is one line with a count: the same tool, showing the same or showing nothing.
    if (last && last.name === name && (last.detail ?? '') === detail) last.count++;
    else this.steps.push({ name, count: 1, ...(detail ? { detail } : {}) });
    while (this.steps.length > MAX_STEPS) this.omitted += this.steps.shift()!.count;
    this.total++;
    this.dirty = true;
    this.schedule();
  }

  private cancelTimer(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  /** When the next write is due, or null when none is. */
  private dueAt(): number | null {
    if (this.startedAt === null) return null;
    if (this.written === 0) return this.dirty ? this.startedAt + this.opts.firstDelayMs : null;
    if (this.lastWrittenAt === null) return null;
    // The first send is still on its way: what kind of surface it is on is not known yet.
    if (this.handle === null) return null;
    if (this.handle.unlimited) {
      if (this.written >= MAX_UNLIMITED_WRITES) return null;
      if (!this.dirty && this.handle.stepsOnly) return null;
      return this.lastWrittenAt + (this.dirty ? UNLIMITED_GAP_MS : HEARTBEAT_MS);
    }
    if (!this.dirty || this.written >= this.opts.maxUpdates) return null;
    return this.lastWrittenAt + Math.round(this.opts.minIntervalMs * GAP_GROWTH ** Math.max(0, this.written - 1));
  }

  private schedule(): void {
    this.cancelTimer();
    if (this.stopped || this.dead || this.stale || this.opts.maxUpdates <= 0) return;
    const dueAt = this.dueAt();
    if (dueAt === null) return;
    const wait = dueAt - this.now();
    if (wait <= 0) {
      this.write();
      return;
    }
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.schedule();
    }, wait);
  }

  private write(): void {
    const view = this.view();
    const first = this.written === 0;
    this.dirty = false;
    this.written++;
    this.lastWrittenAt = this.now();
    if (first) {
      this.enqueue(async () => {
        this.handle = await this.opts.send(view);
        if (this.handle === null) {
          this.dead = true;
          return;
        }
        // A send that took longer than it is waited for was given up as failed. It was only slow:
        // its message is on screen, and it is the one this turn has.
        this.dead = false;
        // The send may have come back after the turn ended, and after its place in the queue was given
        // up: a message left at "Working" under the answer would mislead, so it is closed right here.
        if (this.finalView !== null) await this.close().catch(() => undefined);
        // Now that the kind of surface is known: what came in meanwhile, and the clock.
        else this.schedule();
      }, 'send');
    } else {
      this.enqueue(async () => {
        // A view that waited its turn until the turn was over is out of date: only the closing view follows.
        if (this.handle !== null && !this.stale && !this.stopped) await this.opts.edit(this.handle.id, view);
      }, 'update');
      this.schedule();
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
        if (failed && kind === 'update') {
          this.stale = true;
          this.cancelTimer();
        }
        resolve();
      };
      const timer = this.setTimer(() => settle(true), this.opts.writeTimeoutMs ?? WRITE_TIMEOUT_MS);
      task().then(() => settle(false), () => settle(true));
    }));
  }

  private view(end?: ProgressEnd): ProgressView {
    const elapsed = this.startedAt === null ? 0 : this.now() - this.startedAt;
    const status = end
      ? [END_WORDS[end], stepCount(this.total), seconds(elapsed)]
      : ['Working', ...(this.label ? [this.label] : []), stepCount(this.total), seconds(elapsed)];
    return {
      status: status.join(' · '),
      label: this.label,
      steps: this.steps.map((step) => ({ ...step })),
      omitted: this.omitted,
      ended: end !== undefined,
      ...(end ? { end } : {}),
    };
  }
}
