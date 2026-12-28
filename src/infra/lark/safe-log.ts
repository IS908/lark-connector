// Ported from codex-lark-plugin v2.22.0: src/safe-log.ts
function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value) return value;
  }
  return undefined;
}

function pickHeader(headers: unknown, ...names: string[]): string | undefined {
  if (!headers || typeof headers !== 'object') return undefined;
  const record = headers as Record<string, unknown>;
  for (const name of names) {
    const direct = record[name];
    if (typeof direct === 'string' && direct) return direct;
    const lower = record[name.toLowerCase()];
    if (typeof lower === 'string' && lower) return lower;
  }
  return undefined;
}

export function redactErrorForLog(err: unknown): unknown {
  if (Array.isArray(err)) return err.map(redactErrorForLog);
  if (!err || typeof err !== 'object') return err instanceof Error ? err.message : err;

  const anyErr = err as any;
  const response = anyErr.response;
  const data = response?.data ?? anyErr.data;
  const apiError = data && typeof data === 'object' ? data : null;
  const apiErrorInner = apiError?.error && typeof apiError.error === 'object' ? apiError.error : null;
  const config = response?.config ?? anyErr.config;

  // Changed for lark-connector: an answer of the platform ({ code, msg }) is not an Error. It used to
  // be logged as "[object Object]" under a name of undefined; it keeps its own words now.
  const out: Record<string, unknown> = {
    ...(anyErr.name !== undefined ? { name: anyErr.name } : {}),
    message: anyErr.message ?? (typeof anyErr.msg === 'string' ? anyErr.msg : String(err)),
  };
  if (anyErr.code) out.code = anyErr.code;
  if (response?.status) out.status = response.status;
  if (response?.statusText) out.statusText = response.statusText;

  if (apiError?.code || apiError?.msg) {
    out.feishu = {
      code: apiError.code,
      msg: apiError.msg,
      log_id: firstString(apiError.log_id, apiErrorInner?.log_id, pickHeader(response?.headers, 'x-tt-logid')),
      request_id: pickHeader(response?.headers, 'x-request-id', 'request-id'),
      field_violations: apiError.field_violations ?? apiErrorInner?.field_violations,
    };
  }

  if (config?.method || config?.url) {
    out.request = {
      method: config.method,
      url: config.url,
    };
  }

  return out;
}

export function logSafeError(message: string, err: unknown): void {
  console.error(message, redactErrorForLog(err));
}

// Added for lark-connector: everything below. The SDK logs more than failures, and its lines go to a
// file that agents on this machine can be asked to read.
// The name of a field that holds a credential, whatever the spelling: accessToken, access_token, Proxy-Authorization.
const SECRET_NAME = /secret|token|ticket|accesskey|encryptkey|authorization|cookie|password/;
const holdsSecret = (key: string): boolean => SECRET_NAME.test(key.toLowerCase().replace(/[_-]/g, ''));
const SECRET_WORD = '[A-Za-z_-]*(?:secret|token|ticket|access_?key|encrypt_?key|authorization|cookie|password)[A-Za-z_-]*';
const SECRET_IN_TEXT: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
  // Tokens Feishu issues: t- for a tenant, u- for a user, a- for an app, ur- to renew one. They start with a
  // long run without a hyphen, which words like "t-distributed-…" and "u-boot-tools" do not.
  [/\b(ur|[tua])-[A-Za-z0-9._]{20,}[A-Za-z0-9._-]*/g, '$1-[redacted]'],
  // name=value, as in an address. A short value is a number or a flag, not a credential.
  [new RegExp(`\\b(${SECRET_WORD})=[^&\\s"'<>]{8,}`, 'gi'), '$1=[redacted]'],
  // "name":"value", as in a body printed as text; the quotes may be escaped.
  [new RegExp(`(\\\\?["'])(${SECRET_WORD})(\\\\?["']\\s*:\\s*\\\\?["'])[^"'\\\\]+`, 'gi'), '$1$2$3[redacted]'],
];

/** A text on its way into the log, with what has the shape of a credential taken out. */
export function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_IN_TEXT) out = out.replace(pattern, replacement);
  return out;
}

/**
 * A value on its way into the log, with credentials taken out: by the name of the field that holds them,
 * and by their shape inside any text. Errors and failed requests are cut down as {@link redactErrorForLog} does.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
  return safely(() => redacted(value, depth));
}

/** A logger must not fail the code that calls it, whatever it is handed; what cannot be read is named as such, the rest is kept. */
function safely(read: () => unknown): unknown {
  try {
    return read();
  } catch {
    return '[unloggable]';
  }
}

function redacted(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return `<${value.byteLength} bytes>`;
  if (value instanceof Date) return value;
  if (depth > 5) return '[…]';
  if (Array.isArray(value)) return value.map((item) => safely(() => redacted(item, depth + 1)));
  const record = value as Record<string, unknown>;
  // An error, or a failed request (it has a message next to what was asked or answered): only what says what went wrong.
  const failedRequest = typeof record.message === 'string' && (typeof record.response === 'object' || typeof record.config === 'object');
  if (value instanceof Error || failedRequest) return redacted(redactErrorForLog(value), depth + 1);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) out[key] = holdsSecret(key) ? '[redacted]' : safely(() => redacted(record[key], depth + 1));
  return out;
}

