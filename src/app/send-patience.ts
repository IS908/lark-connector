// What is done about a send that failed because the network was not there. A laptop is often between
// networks, or just awake, at the moment an answer or a report is ready; giving up after a few seconds
// then loses it. Sending again is only safe when it cannot arrive twice: the caller gives every part of
// what it sends a fixed id (an idempotency key), and Feishu drops a repeat of the same id for an hour.
import { getFeishuApiCode } from '../infra/lark/feishu-retry.js';

/**
 * `not-sent`: the request never reached Feishu (no address, no route, connection refused), so it can be
 * sent again at any time. `unknown-outcome`: it may have arrived (the connection broke, no answer came in
 * time, a 5xx), so a repeat is only safe while Feishu still drops repeats of its id.
 */
export type NetworkFailure = 'not-sent' | 'unknown-outcome';

// The second line: the connection was made to something that is not Feishu (a captive portal, a proxy that
// answers with a certificate of its own), or there was no address to send from. The request was never written.
const NOT_SENT = new RegExp('\\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|ENETDOWN|EHOSTDOWN'
  + '|EADDRNOTAVAIL|EPROTO|ERR_TLS_CERT_ALTNAME_INVALID|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT_LOCALLY)\\b');
const UNKNOWN_OUTCOME = /\b(ECONNRESET|ETIMEDOUT|ECONNABORTED|ESOCKETTIMEDOUT|EPIPE|ERR_NETWORK)\b|socket hang up|timed out|timeout of \d+ ?ms exceeded|network error/i;

/** Feishu drops a repeat of the same id for an hour; the margin covers the time a send itself takes. */
const RESEND_WINDOW_MS = 50 * 60_000;
/** A send that never left is still worth delivering after a night with the lid closed; after this it is dropped. */
const GIVE_UP_AFTER_MS = 12 * 60 * 60_000;
const OFFLINE_RECHECK_MS = 15_000;
/** Where Feishu is reached through a proxy the probe never says yes: after this long it is tried anyway. */
const OFFLINE_HOLD_MAX_MS = 10 * 60_000;
const DEFAULT_FIRST_DELAY_MS = 5_000;
const DEFAULT_MAX_DELAY_MS = 60_000;

/** Whether a failed send failed on the network, from the error itself or from the text of a reported failure. Null: it was refused, or failed otherwise. */
export function networkFailureKind(failure: unknown): NetworkFailure | null {
  if (failure === null || failure === undefined) return null;
  if (typeof failure === 'string') return NOT_SENT.test(failure) ? 'not-sent' : UNKNOWN_OUTCOME.test(failure) ? 'unknown-outcome' : null;
  let status: number | undefined;
  const texts: string[] = [];
  let neverConnected = false;
  let earlierMayHaveArrived = false;
  // A wrapped error keeps what it wraps as its cause.
  let current: unknown = failure;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const err = current as { code?: unknown; status?: unknown; response?: { status?: unknown }; message?: unknown; cause?: unknown; syscall?: unknown; earlierErrors?: unknown };
    if (typeof err.code === 'string') texts.push(err.code);
    if (typeof err.message === 'string') texts.push(err.message);
    if (err.syscall === 'connect') neverConnected = true;
    // The transport tried more than once and tells of the last try; any earlier one may have got through.
    if (Array.isArray(err.earlierErrors) && err.earlierErrors.some((earlier) => networkFailureKind(earlier) === 'unknown-outcome')) earlierMayHaveArrived = true;
    const seen = typeof err.response?.status === 'number' ? err.response.status : typeof err.status === 'number' ? err.status : undefined;
    status ??= seen;
    current = err.cause;
  }
  if (status !== undefined) return status >= 500 ? 'unknown-outcome' : null;
  // Feishu answered with a code of its own: a refusal, whatever the wording.
  if (getFeishuApiCode(failure) !== null) return null;
  const text = texts.join(' ');
  const kind = NOT_SENT.test(text) ? 'not-sent' : UNKNOWN_OUTCOME.test(text) ? (neverConnected ? 'not-sent' : 'unknown-outcome') : null;
  return kind === 'not-sent' && earlierMayHaveArrived ? 'unknown-outcome' : kind;
}

export type AfterFailure =
  /** Worth sending again now. */
  | 'again'
  /** It may have arrived, and a repeat could now arrive as a second copy. */
  | 'outcome-unknown'
  /** It never left, for so long that it is dropped. */
  | 'too-long';

export interface Patience {
  /** Called after each network failure of the same send. Waits, then says whether to send again. Never rejects. */
  afterFailure(kind: NetworkFailure): Promise<AfterFailure>;
  /** How long ago the first failure was, or 0 when there was none. */
  waitedMs(): number;
}

export function createPatience(deps: {
  /** Whether Feishu can be reached. Without it the wait is by time alone. */
  online?: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  firstDelayMs?: number;
  maxDelayMs?: number;
} = {}): Patience {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const maxDelayMs = deps.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  let delay = deps.firstDelayMs ?? DEFAULT_FIRST_DELAY_MS;
  let firstFailureAt: number | null = null;
  let unknownSince: number | null = null;

  const reachable = async (): Promise<boolean> => {
    if (!deps.online) return true;
    try { return await deps.online(); } catch { return false; }
  };

  return {
    waitedMs: () => (firstFailureAt === null ? 0 : now() - firstFailureAt),
    async afterFailure(kind) {
      firstFailureAt ??= now();
      if (kind === 'unknown-outcome') unknownSince ??= now();
      await sleep(delay);
      delay = Math.min(delay * 2, maxDelayMs);
      const heldSince = now();
      while (!await reachable()) {
        if (now() - heldSince >= OFFLINE_HOLD_MAX_MS || now() - firstFailureAt >= GIVE_UP_AFTER_MS) break;
        await sleep(OFFLINE_RECHECK_MS);
      }
      if (unknownSince !== null && now() - unknownSince >= RESEND_WINDOW_MS) return 'outcome-unknown';
      if (now() - firstFailureAt >= GIVE_UP_AFTER_MS) return 'too-long';
      return 'again';
    },
  };
}
