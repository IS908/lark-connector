// Ported from codex-lark-plugin v2.22.0: src/sdk-channel-runtime.ts
import type {
  CardActionEvent,
  CardActionResponse,
  CommentEvent,
  LarkChannel as SdkLarkChannel,
  NormalizedMessage,
  ReactionEvent,
  RejectEvent,
} from '@larksuite/channel';
import { appConfig } from '../../config.js';
import { ConnectionWatch } from './connection-watch.js';
import type { SdkChannelRuntimeTarget } from './lark-message.js';
import { createSdkChannelScaffold } from './sdk-channel-scaffold.js';
import { debugLog } from './debug-log.js';
import { logSafeError } from './safe-log.js';

type SdkRuntimeChannel = Pick<
  SdkLarkChannel,
  | 'addReaction'
  | 'botIdentity'
  | 'comments'
  | 'connect'
  | 'disconnect'
  | 'downloadResource'
  | 'fetchMessage'
  | 'on'
>;

export interface SdkRuntimeOptions {
  createChannel?: () => SdkRuntimeChannel;
}

/** Added for lark-connector: something that has the connection made anew when it can no longer be trusted. */
export type ConnectionWatcher = (reconnect: () => Promise<void>, connected: () => boolean) => { stop(): void } | null;

const say = (line: string) => console.error(`[connection] ${new Date().toISOString()} ${line}`);

function watchWithTimer(reconnect: () => Promise<void>, connected: () => boolean): { stop(): void } | null {
  if (!appConfig.connectionWatch) return null;
  const watch = new ConnectionWatch({ reconnect, connected, log: say });
  watch.start();
  return watch;
}

export interface SdkRuntimeRetryOptions extends SdkRuntimeOptions {
  /** Added for lark-connector: how the connection is watched once it stands. Default: see `ConnectionWatch`. */
  watchConnection?: ConnectionWatcher;
  retryDelayMs?: number | ((attempt: number, err: unknown) => number);
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  onConnected?: (sdkChannel: SdkRuntimeChannel) => void | Promise<void>;
  onStopped?: (err: unknown) => void | Promise<void>;
}

export interface SdkRuntimeRetryController {
  stop(): void;
}

const DEFAULT_RETRY_DELAY_MS = 10_000;
/** Added for lark-connector: how often the timer that keeps the process fires. It does nothing; a day is as good as any. */
const HOLD_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 60_000;

function retryDelay(options: SdkRuntimeRetryOptions, attempt: number, err: unknown): number {
  const configured = options.retryDelayMs;
  const raw = typeof configured === 'function'
    ? configured(attempt, err)
    : configured ?? Math.min(DEFAULT_RETRY_DELAY_MS * 2 ** Math.min(attempt - 1, 3), MAX_RETRY_DELAY_MS);
  return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : DEFAULT_RETRY_DELAY_MS;
}

export async function startSdkChannelRuntime(
  channel: SdkChannelRuntimeTarget,
  options: SdkRuntimeOptions = {},
): Promise<SdkRuntimeChannel> {
  const sdkChannel = options.createChannel?.() ?? createSdkChannelScaffold();
  channel.setSdkTransportChannel(sdkChannel as any);

  sdkChannel.on('message', async (message: NormalizedMessage) => {
    try {
      await channel.handleSdkMessageEvent(message, sdkChannel);
    } catch (err) {
      logSafeError('[sdk-channel] Error handling message event:', err);
    }
  });

  sdkChannel.on('cardAction', async (event: CardActionEvent) => {
    try {
      return await channel.handleSdkCardActionEvent(event);
    } catch (err) {
      logSafeError('[sdk-channel] Error handling card action event:', err);
      return {
        toast: {
          type: 'error',
          content: '任务操作失败，请稍后重试。',
        },
      } satisfies CardActionResponse;
    }
  });

  sdkChannel.on('reaction', async (reaction: ReactionEvent) => {
    try {
      await channel.handleSdkReactionEvent(reaction);
    } catch (err) {
      logSafeError('[sdk-channel] Error handling reaction event:', err);
    }
  });

  // A comment in a cloud document that mentions the bot. Nothing arrives unless the app subscribes to the event.
  sdkChannel.on('comment', async (comment: CommentEvent) => {
    try {
      await channel.handleSdkCommentEvent(comment, sdkChannel);
    } catch (err) {
      logSafeError('[sdk-channel] Error handling comment event:', err);
    }
  });

  sdkChannel.on('reject', (event: RejectEvent) => {
    debugLog(
      `[sdk-channel] Rejected message ${event.messageId} chat=${event.chatId} sender=${event.senderId}: ${event.reason}`,
    );
  });

  sdkChannel.on('error', (err: unknown) => {
    logSafeError('[sdk-channel] Runtime error:', err);
  });

  // Added for lark-connector: when the connection went away and when it came back.
  sdkChannel.on('reconnecting', () => say('connection lost; reconnecting'));
  sdkChannel.on('reconnected', () => say('connected again'));

  await sdkChannel.connect();
  channel.setBotOpenId(sdkChannel.botIdentity?.openId);
  debugLog('[sdk-channel] SDK channel runtime connected');
  return sdkChannel;
}

export function startSdkChannelRuntimeWithRetry(
  channel: SdkChannelRuntimeTarget,
  options: SdkRuntimeRetryOptions = {},
): SdkRuntimeRetryController {
  let stopped = false;
  let retryTimer: NodeJS.Timeout | null = null;
  let wakeRetry: (() => void) | null = null;
  let watch: { stop(): void } | null = null;
  // Added for lark-connector. A runtime that was started is a reason for the process to stay, connected or
  // not. Without this the only things that keep it are the socket and the SDK's reconnect timers: a forced
  // reconnect that fails leaves neither, every other timer here and in the SDK is unreferenced, and the
  // process ends, with exit code 0 and nothing in the log.
  let hold: NodeJS.Timeout | null = setInterval(() => {}, HOLD_INTERVAL_MS);

  const waitForRetry = (delayMs: number) => new Promise<void>((resolve) => {
    if (delayMs <= 0 || stopped) {
      resolve();
      return;
    }
    wakeRetry = resolve;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      wakeRetry = null;
      resolve();
    }, delayMs);
  });

  const run = async () => {
    for (let attempt = 1; !stopped; attempt++) {
      try {
        const sdkChannel = await startSdkChannelRuntime(channel, options);
        if (!stopped) {
          try {
            await options.onConnected?.(sdkChannel);
          } catch (err) {
            logSafeError('[sdk-channel] Runtime post-connect startup failed:', err);
            try {
              await sdkChannel.disconnect();
            } catch (disconnectError) {
              logSafeError('[sdk-channel] Runtime disconnect after startup failure failed:', disconnectError);
            }
            throw err;
          }
        }
        if (!stopped) {
          // Added for lark-connector. The SDK does not offer this reconnect to its callers; it is the
          // one its own keepalive uses. Without it the connection still recovers, only later.
          const forceReconnect = (sdkChannel as { forceReconnect?: unknown }).forceReconnect;
          if (typeof forceReconnect === 'function') {
            const status = (sdkChannel as { getConnectionStatus?: () => { state?: string } | undefined }).getConnectionStatus;
            watch = (options.watchConnection ?? watchWithTimer)(
              () => forceReconnect.call(sdkChannel) as Promise<void>,
              () => typeof status === 'function' && status.call(sdkChannel)?.state === 'connected',
            );
          } else {
            say('this channel cannot be reconnected on demand; after sleep or a change of network it recovers by itself, within a few minutes');
          }
        }
        return;
      } catch (err) {
        if (stopped) {
          await options.onStopped?.(err);
          return;
        }
        const delayMs = retryDelay(options, attempt, err);
        logSafeError(`[sdk-channel] Runtime startup attempt ${attempt} failed; retrying in ${delayMs}ms:`, err);
        options.onRetry?.(err, attempt, delayMs);
        await waitForRetry(delayMs);
      }
    }
  };

  void run().catch(async (err) => {
    if (!stopped) {
      logSafeError('[sdk-channel] Runtime retry loop stopped:', err);
      await options.onStopped?.(err);
    }
  });

  return {
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      wakeRetry?.();
      wakeRetry = null;
      watch?.stop();
      watch = null;
      if (hold) clearInterval(hold);
      hold = null;
    },
  };
}
