// Ported from codex-lark-plugin v2.22.0: src/sdk-channel-scaffold.ts
import { createLarkChannel, type LarkChannelOptions } from '@larksuite/channel';
import { LoggerLevel } from '@larksuiteoapi/node-sdk';
import { appConfig } from '../../config.js';
import { redactErrorForLog, redactForLog, redactText } from './safe-log.js';

// Changed for lark-connector: every line carries the time. Most of what the SDK logs is about the
// connection, and "it stopped answering after I changed networks" cannot be traced without it.
function makeSdkChannelLogger(prefix: string) {
  const at = () => new Date().toISOString();
  let noticeShown = false;
  return {
    info: (...args: any[]) => {
      // Added for lark-connector: the SDK explains at every connect, in eleven lines, where long
      // connections are switched on. Once is enough; a laptop reconnects dozens of times a day.
      // The SDK hands a line over as one list of its parts.
      if ((args.flat(3) as unknown[]).some((arg) => typeof arg === 'string' && arg.startsWith(SUBSCRIPTION_NOTICE))) {
        if (noticeShown) return;
        noticeShown = true;
      }
      console.error(`[${prefix}] ${at()}`, ...args.map((arg) => redactForLog(arg)));
    },
    // Changed for lark-connector: every level goes through the same removal of credentials, not only errors.
    warn: (...args: any[]) => console.error(`[${prefix}][warn] ${at()}`, ...args.map((arg) => redactForLog(arg))),
    error: (...args: any[]) => {
      const refused = describeRefusedRequest(args);
      // The line is put together from the SDK's words and Feishu's: both are texts that can carry a token.
      if (refused) console.error(`[${prefix}][error] ${at()} ${redactText(refused)}`);
      else console.error(`[${prefix}][error] ${at()}`, ...args.map((arg) => redactForLog(arg)));
    },
    debug: (...args: any[]) => console.error(`[${prefix}][debug] ${at()}`, ...args.map((arg) => redactForLog(arg))),
    trace: (...args: any[]) => console.error(`[${prefix}][trace] ${at()}`, ...args.map((arg) => redactForLog(arg))),
  };
}

const SUBSCRIPTION_NOTICE = 'receive events or callbacks through persistent connection';

/**
 * Added for lark-connector: a request Feishu answered with a refusal, as one line: the HTTP status,
 * the platform's code and words, what was asked (without its query) and the id to quote to support.
 * Null for anything else. The SDK hands such a failure over as a list of nested objects, which the
 * log printed over fifteen lines.
 */
function describeRefusedRequest(args: unknown[]): string | null {
  const flat = args.flat(3) as unknown[];
  const parts = flat.map(redactErrorForLog).filter((part): part is Record<string, any> => !!part && typeof part === 'object');
  const failure = parts.find((part) => typeof part.status === 'number');
  if (!failure) return null;
  // What the SDK says the request was for ("[ws]", "pull connect config failed") stays in front.
  const said = flat.filter((part): part is string => typeof part === 'string' && part.length > 0).map((part) => part.replace(/\s+/g, ' ').slice(0, 120));
  const answer = failure.feishu ?? parts.find((part) => part !== failure && typeof part.code === 'number');
  const code = answer?.code;
  const words = typeof answer?.msg === 'string' ? answer.msg : typeof answer?.message === 'string' && answer !== failure ? answer.message : '';
  const request = failure.request as { method?: unknown; url?: unknown } | undefined;
  let what = '';
  if (typeof request?.url === 'string') {
    const path = request.url.replace(/^[a-z]+:\/\/[^/]+/i, '').replace(/[?#].*$/, '');
    what = `${typeof request.method === 'string' ? `${request.method.toUpperCase()} ` : ''}${path}`;
  }
  const logId = failure.feishu?.log_id;
  return [
    ...(said.length > 0 ? [said.join(' ')] : []),
    `request failed: HTTP ${failure.status}`,
    ...(code !== undefined ? [`code ${code}`] : []),
    ...(words ? [String(words).replace(/\s+/g, ' ').slice(0, 200)] : []),
    ...(what ? [what] : []),
    ...(typeof logId === 'string' && logId ? [`log_id ${logId}`] : []),
  ].join(' · ');
}

// Added for lark-connector: what keeps a long connection from staying dead. All three are off in the
// SDK unless asked for.
/**
 * Seconds a ping may go unanswered before the connection is dropped and made anew. Without it a
 * connection that silently died is found only when the system gives up on it, minutes later. With
 * it: at the next ping (the server sets their pace, two minutes at the time of writing) plus this.
 * Has to stay shorter than the pause between pings: every ping starts the wait afresh.
 */
const WS_PING_TIMEOUT_SECONDS = 10;
/** One handshake may take this long. Without it a handshake that hangs is waited for forever, and no further attempt is ever made. */
const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
/**
 * Added for lark-connector: how long a request to Feishu may go without an answer. Well above what a slow
 * day needs (8 s per call was measured), and it is the time until the answer begins, so a long download is
 * not cut off by it.
 */
const HTTP_TIMEOUT_MS = 60_000;

export function buildSdkChannelOptions(): LarkChannelOptions {
  return {
    appId: appConfig.appId,
    appSecret: appConfig.appSecret,
    transport: 'websocket',
    policy: {
      requireMention: false,
    },
    // Exec commands must stay paired with their own event and authenticated sender.
    safety: {
      chatQueue: { enabled: true, mergeWhileBusy: false },
      batch: { text: { maxMessages: 1 } },
    },
    wsConfig: { pingTimeout: WS_PING_TIMEOUT_SECONDS },
    handshakeTimeoutMs: WS_HANDSHAKE_TIMEOUT_MS,
    // Added for lark-connector. The SDK's requests have no time limit of their own: one that gets no answer
    // (the lid was closed, the network changed) is waited for without end, and what waits with it is a
    // chat's whole queue, or the shutdown. Calls that have a shorter limit of their own keep it.
    httpTimeoutMs: HTTP_TIMEOUT_MS,
    // The SDK looks every 15 seconds; a connection that was not there three times in a row while Feishu can be reached is made anew.
    keepalive: {
      enabled: true,
      // Nothing to do but say so: the next look tries again.
      onUnrecoverable: (err) => console.error(`[lark-channel-sdk][error] ${new Date().toISOString()} forced reconnect failed; it is tried again:`, redactErrorForLog(err)),
    },
    logger: makeSdkChannelLogger('lark-channel-sdk'),
    loggerLevel: LoggerLevel.info,
    includeRawEvent: true,
    source: 'lark-connector',
  };
}

export function createSdkChannelScaffold() {
  return createLarkChannel(buildSdkChannelOptions());
}

export function validateSdkChannelScaffold(): void {
  const channel = createSdkChannelScaffold();
  void channel;
  console.error('[sdk-channel] SDK scaffold validated.');
}
