import type { AgentEvent } from '../ports/agent.js';

export interface ProgressReporterOptions {
  /** No progress message before the turn has run this long. */
  firstDelayMs: number;
  maxMessages: number;
  minIntervalMs: number;
  send: (text: string) => Promise<void>;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

/**
 * Turns an agent's tool-call events into a few short progress messages for long turns.
 * The channel core produces these itself, so every agent gets the same behaviour.
 */
export class ProgressReporter {
  private readonly now: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private startedAt: number | null = null;
  private lastSentAt: number | null = null;
  private sent = 0;
  private pendingTool: string | null = null;
  private timer: unknown = null;
  private stopped = false;

  constructor(private readonly opts: ProgressReporterOptions) {
    this.now = opts.now ?? Date.now;
    this.setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = opts.clearTimer ?? ((handle) => clearTimeout(handle as NodeJS.Timeout));
  }

  start(): void {
    this.startedAt = this.now();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  onEvent(event: AgentEvent): void {
    if (this.stopped || event.kind !== 'tool' || event.phase !== 'start') return;
    this.pendingTool = event.name;
    this.schedule();
  }

  private schedule(): void {
    if (this.stopped || this.startedAt === null || this.pendingTool === null || this.sent >= this.opts.maxMessages) return;
    const dueAt = Math.max(
      this.startedAt + this.opts.firstDelayMs,
      this.lastSentAt === null ? 0 : this.lastSentAt + this.opts.minIntervalMs,
    );
    const wait = dueAt - this.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    if (this.timer !== null) return; // already waiting; the latest tool name is picked up when it fires
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.schedule();
    }, wait);
  }

  private flush(): void {
    const tool = this.pendingTool;
    if (tool === null) return;
    this.pendingTool = null;
    this.sent++;
    this.lastSentAt = this.now();
    void this.opts.send(`正在执行：${tool}`).catch(() => {
      // progress is best-effort; a failed send must not disturb the turn
    });
  }
}
