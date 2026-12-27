/**
 * Whether an automatic archive of a conversation may start, and what got in the way of one that failed.
 *
 * A conversation is archived when it has been quiet for hours. On a laptop that is about when the
 * lid was closed: the summary was then started the moment the machine woke, before it had a network,
 * or the machine went to sleep under it. Most summaries that failed in real use failed that way, and
 * each held an agent process until its time ran out.
 */
export interface FlushGate {
  /** Whether the machine has a network right now. Never rejects. */
  online(): Promise<boolean>;
  /**
   * Watches the machine while one flush runs. `disturbed`, asked when the flush has failed, says what
   * happened to the machine meanwhile, or null when nothing was seen. Either call ends the watch.
   */
  watch(): { stop(): void; disturbed(): Promise<string | null> };
}

/** How often a running flush is looked at. */
const WATCH_INTERVAL_MS = 5_000;
/** A look that comes this much later than it should have means the machine was asleep. */
const ASLEEP_AFTER_MS = 30_000;

export function createFlushGate(deps: {
  /** Whether the outside can be reached; may reject, which counts as no. */
  reachable: () => Promise<boolean>;
  now?: () => number;
}): FlushGate {
  const now = deps.now ?? Date.now;
  const online = async (): Promise<boolean> => {
    try {
      return await deps.reachable();
    } catch {
      return false;
    }
  };
  return {
    online,
    watch() {
      let last = now();
      let slept = false;
      const look = (): void => {
        const at = now();
        if (at - last > ASLEEP_AFTER_MS) slept = true;
        last = at;
      };
      let timer: NodeJS.Timeout | null = setInterval(look, WATCH_INTERVAL_MS);
      // The watch alone does not keep the process alive.
      timer.unref?.();
      const stop = (): void => {
        if (timer) clearInterval(timer);
        timer = null;
      };
      return {
        stop,
        async disturbed() {
          // One more look: a run that the machine woke up into has had none since.
          look();
          stop();
          if (slept) return 'the machine was asleep meanwhile';
          return await online() ? null : 'the network was gone';
        },
      };
    },
  };
}
