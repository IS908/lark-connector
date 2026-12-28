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
const SECRET_KEY = /^(authorization|app_?secret|secret|password|cookie|set-cookie|ticket|access_key|(tenant_|user_|app_|refresh_)?access_token|refresh_token|token)$/i;
const SECRET_IN_TEXT: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 [redacted]'],
  // Tokens Feishu issues: t- for a tenant, u- for a user, a- for an app.
  [/\b([tua])-[A-Za-z0-9._-]{20,}/g, '$1-[redacted]'],
  [/\b(access_key|ticket|app_secret|secret|token|tenant_access_token|access_token|refresh_token|authorization)=[^&\s"'<>]+/gi, '$1=[redacted]'],
];

function redactText(text: string): string {
  let out = text;
  for (const [pattern, replacement] of SECRET_IN_TEXT) out = out.replace(pattern, replacement);
  return out;
}

/**
 * A value on its way into the log, with credentials taken out: by the name of the field that holds them,
 * and by their shape inside any text. Errors and failed requests are cut down as {@link redactErrorForLog} does.
 */
export function redactForLog(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (depth > 5) return '[…]';
  if (Array.isArray(value)) return value.map((item) => redactForLog(item, depth + 1));
  const record = value as Record<string, unknown>;
  // An error, or a failed request: only what says what went wrong.
  if (value instanceof Error || record.response !== undefined || record.config !== undefined) return redactForLog(redactErrorForLog(value), depth + 1);
  const out: Record<string, unknown> = {};
  for (const [key, held] of Object.entries(record)) out[key] = SECRET_KEY.test(key) ? '[redacted]' : redactForLog(held, depth + 1);
  return out;
}

