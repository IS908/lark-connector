import type { AppConfig } from '../config.js';
import { jobTimezone } from '../infra/jobs/job-timezone.js';
import { computeLatestDueRun, computeNextRun, listAllJobs, mutateJob } from '../infra/jobs/job-store.js';
import type { JobRunner } from './job-runner.js';

/** A scan more than this late was not held up by the process: the machine was asleep. */
const LATE_MEANS_ASLEEP_MS = 30_000;
const MAX_OFFLINE_SCANS = 10;

/**
 * Finds jobs that are due and hands them to the runner. It keeps no state of its own: what has run is
 * recorded in each job file, and the cursor is moved — on disk — before a run starts, so a slot can
 * never run twice, whatever happens to the process.
 */
export class JobScheduler {
  private readonly config: Pick<AppConfig, 'cronEnabled' | 'cronScanIntervalSeconds' | 'cronMaxLatenessHours'>;
  private readonly jobRunner: JobRunner;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly online: (() => Promise<boolean>) | null;
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;
  private lastScanAt: number | null = null;
  private offlineScans = 0;
  private putOffSaid = false;
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(deps: {
    config: Pick<AppConfig, 'cronEnabled' | 'cronScanIntervalSeconds' | 'cronMaxLatenessHours'>;
    jobRunner: JobRunner; now?: () => number; log?: (line: string) => void;
    /** Whether Feishu can be reached. With it, nothing is started while it cannot be: the slots stay due. */
    online?: () => Promise<boolean>;
  }) {
    this.online = deps.online ?? null;
    this.config = deps.config;
    this.jobRunner = deps.jobRunner;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
  }

  /** Repairs what the previous process left unfinished, runs a first scan, then scans on an interval. */
  async start(): Promise<void> {
    if (!this.config.cronEnabled) return;
    for (const job of await listAllJobs()) {
      this.track(this.jobRunner.recover(job.meta.id).catch((err) => this.log(`[jobs] recovery of ${job.meta.id} failed: ${String(err)}`)));
    }
    await this.settled();
    await this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.config.cronScanIntervalSeconds * 1000);
    this.timer.unref();
  }

  /** Ends the scanning. Runs already under way are not touched. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when every run and recovery started so far has finished. */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  /** One scan. Starts the runs that are due and returns without waiting for them. */
  async tick(): Promise<void> {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const nowMs = this.now();
      if (!await this.mayStart(nowMs)) return;
      for (const job of await listAllJobs()) {
        try {
          const id = job.meta.id;
          if (job.meta.status !== 'active') continue;
          const dueAt = Date.parse(job.runtime.next_run_at);
          if (!Number.isFinite(dueAt) || dueAt > nowMs) continue;
          // Its previous run has not finished: leave the slot due and look again on the next scan.
          if (this.jobRunner.isRunning(id)) continue;

          const timezone = jobTimezone(job.meta);
          const next = computeNextRun(job.meta.schedule, timezone, new Date(nowMs));
          // Several slots may have been missed; they collapse into one run, timed by the latest of them.
          const latest = Math.min(nowMs, Math.max(dueAt, Date.parse(computeLatestDueRun(job.meta.schedule, new Date(nowMs), timezone))));

          let claimed = false;
          await mutateJob(id, (stored) => {
            // The job may have been paused, changed or already claimed since it was listed.
            if (stored.meta.status !== 'active' || stored.runtime.next_run_at !== job.runtime.next_run_at) return false;
            stored.runtime.next_run_at = next;
            claimed = true;
            return undefined;
          });
          if (!claimed) continue;

          const limitMs = this.config.cronMaxLatenessHours * 3600 * 1000;
          if (limitMs > 0 && nowMs - latest > limitMs) {
            this.log(`[jobs] ${id}: skipped a run that was ${Math.round((nowMs - latest) / 60000)} minutes late; next run at ${next}`);
            continue;
          }
          this.track(this.jobRunner.run(id, 'schedule'));
        } catch (err) {
          // A job with a broken definition must not stop the others.
          this.log(`[jobs] ${job.meta.id}: could not be scheduled: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      this.log(`[jobs] scan failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.scanning = false;
    }
  }

  /**
   * Whether this scan may start runs. A job that comes due while the lid is closed would otherwise start
   * the moment the machine wakes, before the network is back: the agent runs offline, and the report has
   * nowhere to go. A scan that is put off uses up no slot; what was due stays due, and several missed
   * slots still collapse into one run.
   */
  private async mayStart(nowMs: number): Promise<boolean> {
    const previous = this.lastScanAt;
    this.lastScanAt = nowMs;
    // A scan that comes late means the machine was asleep. The next one, a scan interval later, looks again.
    if (previous !== null && nowMs - previous > this.config.cronScanIntervalSeconds * 1000 + LATE_MEANS_ASLEEP_MS) {
      this.log('[jobs] scan put off: the machine was asleep; jobs that are due start once it is awake and online');
      return false;
    }
    if (!this.online) return true;
    let reachable = false;
    try { reachable = await this.online(); } catch { reachable = false; }
    if (reachable) {
      this.offlineScans = 0;
      this.putOffSaid = false;
      return true;
    }
    // Where Feishu is reached through a proxy the probe never says yes: after this many scans it is tried anyway.
    if (++this.offlineScans > MAX_OFFLINE_SCANS) return true;
    if (!this.putOffSaid) this.log('[jobs] scan put off: no network; jobs that are due start once it is back');
    this.putOffSaid = true;
    return false;
  }

  private track(run: Promise<unknown>): void {
    const tracked = run.catch(() => undefined).finally(() => this.inFlight.delete(tracked));
    this.inFlight.add(tracked);
  }
}
