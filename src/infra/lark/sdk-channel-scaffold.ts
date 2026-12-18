// Ported from codex-lark-plugin v2.22.0: src/sdk-channel-scaffold.ts
import { createLarkChannel, type LarkChannelOptions } from '@larksuite/channel';
import { LoggerLevel } from '@larksuiteoapi/node-sdk';
import { appConfig } from '../../config.js';
import { redactErrorForLog } from './safe-log.js';

// Changed for lark-connector: every line carries the time. Most of what the SDK logs is about the
// connection, and "it stopped answering after I changed networks" cannot be traced without it.
function makeSdkChannelLogger(prefix: string) {
  const at = () => new Date().toISOString();
  return {
    info: (...args: any[]) => console.error(`[${prefix}] ${at()}`, ...args),
    warn: (...args: any[]) => console.error(`[${prefix}][warn] ${at()}`, ...args),
    error: (...args: any[]) => console.error(`[${prefix}][error] ${at()}`, ...args.map(redactErrorForLog)),
    debug: (...args: any[]) => console.error(`[${prefix}][debug] ${at()}`, ...args),
    trace: (...args: any[]) => console.error(`[${prefix}][trace] ${at()}`, ...args),
  };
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
