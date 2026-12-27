import os from 'node:os';

/**
 * The long connection of a machine that sleeps and moves between networks.
 *
 * After the machine wakes up, or after it joined another network, the connection it had looks open
 * and carries nothing: no message arrives, and nothing says so until a ping goes unanswered minutes
 * later. The watch does not wait for that. It notices the sleep (its own timer was held up) or the
 * change (the machine's addresses are different) and has the connection made anew as soon as Feishu
 * can be reached.
 */

/** How often the watch looks. */
const INTERVAL_MS = 5_000;
/** A timer that comes this much later than it should have means the machine was asleep. */
const ASLEEP_AFTER_MS = 30_000;
/** Between two reconnects, so that a network that keeps changing does not turn into a storm. */
const MIN_RECONNECT_GAP_MS = 15_000;
/** Each reconnect that fails doubles the wait for the next, up to this: Feishu is reachable and still will not connect. */
const MAX_RECONNECT_GAP_MS = 5 * 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const PROBE_URL = 'https://open.feishu.cn';

export interface ConnectionWatchDeps {
  /** Drops the connection and makes a new one. Rejects when the new one could not be made. */
  reconnect: () => Promise<void>;
  /** Whether Feishu can be reached right now. */
  reachable?: () => Promise<boolean>;
  /** What the machine's network looks like; a different value means a different network. */
  addresses?: () => string;
  /** Whether the connection stands right now, whoever made it. */
  connected?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
  intervalMs?: number;
}

/**
 * The machine's outward IPv4 addresses. IPv6 is left out: its temporary addresses change on the same
 * network. So are the addresses a machine gives itself while it has no network.
 */
export function networkFingerprint(interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): string {
  const found: string[] = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const entry of list ?? []) {
      if (!entry.internal && entry.family === 'IPv4' && !entry.address.startsWith('169.254.')) found.push(`${name}/${entry.address}`);
    }
  }
  return found.sort().join(',');
}

/** Whether Feishu answers at all. Also what tells an automatic archive that the machine has a network. */
export async function feishuReachable(): Promise<boolean> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), PROBE_TIMEOUT_MS);
  try {
    // Any answer will do: it shows that the way there is open.
    const response = await fetch(PROBE_URL, { method: 'HEAD', signal: abort.signal });
    return response.status > 0;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

function duration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return `${Math.round(ms / 1000)}s`;
  return minutes < 60 ? `${minutes}min` : `${Math.floor(minutes / 60)}h${minutes % 60 ? `${minutes % 60}min` : ''}`;
}

export class ConnectionWatch {
  private readonly reconnect: () => Promise<void>;
  private readonly reachable: () => Promise<boolean>;
  private readonly addresses: () => string;
  private readonly connected: () => boolean;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly intervalMs: number;
  private timer: NodeJS.Timeout | null = null;
  private lastTick: number;
  private known: string;
  /** Why the connection is not trusted any more; null while it is. */
  private reason: string | null = null;
  private waitingSaid = false;
  private busy = false;
  private stopped = false;
  private lastReconnect = Number.NEGATIVE_INFINITY;
  /** Reconnects that failed in a row. */
  private failures = 0;

  constructor(deps: ConnectionWatchDeps) {
    this.reconnect = deps.reconnect;
    this.reachable = deps.reachable ?? feishuReachable;
    this.addresses = deps.addresses ?? (() => networkFingerprint());
    this.connected = deps.connected ?? (() => false);
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? (() => {});
    this.intervalMs = deps.intervalMs ?? INTERVAL_MS;
    this.lastTick = this.now();
    this.known = this.read() ?? '';
  }

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.lastTick = this.now();
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    // The watch alone does not keep the process alive.
    this.timer.unref?.();
  }

  /** Also keeps a look that is under way from reconnecting. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private read(): string | null {
    try {
      return this.addresses();
    } catch {
      return null;
    }
  }

  /** One look. Never throws. */
  async tick(): Promise<void> {
    const now = this.now();
    const gap = now - this.lastTick;
    this.lastTick = now;
    if (gap > ASLEEP_AFTER_MS) this.distrust(`the machine was asleep for ${duration(gap)}`);
    const addresses = this.read();
    if (addresses !== null && addresses !== this.known) {
      this.known = addresses;
      this.distrust('the network changed');
    }
    if (!this.reason || this.busy || this.stopped) return;
    const wait = Math.min(MIN_RECONNECT_GAP_MS * 2 ** Math.min(this.failures, 10), MAX_RECONNECT_GAP_MS);
    const since = now - this.lastReconnect;
    // A clock that was set back says nothing about how long ago the last reconnect was.
    if (since >= 0 && since < wait) return;

    this.busy = true;
    const reason = this.reason;
    try {
      const reachable = await this.reachable().catch(() => false);
      if (!reachable) {
        if (!this.waitingSaid) this.log(`${reason}; waiting for the network before reconnecting`);
        this.waitingSaid = true;
        return;
      }
      if (this.stopped) return;
      this.lastReconnect = this.now();
      // What happens from here on is a reason of its own: it gets its own reconnect.
      this.reason = null;
      this.waitingSaid = false;
      try {
        await this.reconnect();
        this.failures = 0;
        this.log(`${reason}; connected again`);
      } catch (err) {
        // Somebody else's reconnect may have closed this one and succeeded. A connection that stands
        // is what was wanted; tearing it down for another try would only lose it again.
        if (this.isConnected()) {
          this.failures = 0;
          this.log(`${reason}; connected again`);
          return;
        }
        this.failures++;
        this.reason ??= reason;
        this.log(`${reason}; reconnecting failed (${err instanceof Error ? err.message : String(err)}), trying again`);
      }
    } finally {
      this.busy = false;
    }
  }

  private distrust(reason: string): void {
    this.reason = reason;
    this.waitingSaid = false;
    // New circumstances: what failed before may work now.
    this.failures = 0;
  }

  private isConnected(): boolean {
    try {
      return this.connected();
    } catch {
      return false;
    }
  }
}
