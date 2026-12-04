import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentTurnRunner } from '../app/agent-turn-runner.js';
import { CommandHandler } from '../app/command-handler.js';
import { createInboundHandlers } from '../app/handle-inbound-turn.js';
import type { AppConfig } from '../config.js';
import { sweepStaleTurns } from '../infra/actions/action-channel.js';
import { sendMessageHandler } from '../infra/actions/send-message.js';
import type { runAgentProcess } from '../infra/agents/process-runner.js';
import { AgentRegistry } from '../infra/agents/registry.js';
import { revokeAckReactionWithTransport } from '../infra/lark/ack-reactions.js';
import { LarkChannel } from '../infra/lark/channel.js';
import { debugLog } from '../infra/lark/debug-log.js';
import type { LarkMessage } from '../infra/lark/lark-message.js';
import { sendFeishuReply, type ReplyRequest, type ReplySendResult } from '../infra/lark/reply-sender.js';
import { sweepInbox } from '../infra/lark/resource-governance.js';
import { accessControlStore, type AccessControlStore } from '../infra/lark/runtime-access-control.js';
import { ChatDefaultsStore } from '../infra/store/chat-defaults.js';
import { FileSessionStore } from '../infra/store/session-store.js';
import type { AgentAdapter } from '../ports/agent.js';

export interface AppOptions {
  config: AppConfig;
  /** Defaults to the built-in adapters. */
  adapters?: AgentAdapter[];
  /** Replaces the real process runner (tests). */
  spawn?: typeof runAgentProcess;
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
}

export interface App {
  channel: LarkChannel;
  registry: AgentRegistry;
  runner: AgentTurnRunner;
  sessions: FileSessionStore;
  access: AccessControlStore;
  /** Removes turn directories left by crashed turns and trims the attachment inbox. */
  housekeeping(): Promise<void>;
}

/**
 * Composition root: builds every part of the connector and connects them.
 * It prepares local state only — it does not open the Feishu connection.
 */
export async function createApp(opts: AppOptions): Promise<App> {
  const { config } = opts;
  const log = opts.log ?? ((line: string) => { debugLog(line); });

  for (const dir of [config.home, config.sessionsDir, config.inboxDir, config.turnsDir, path.dirname(config.debugLogPath)]) {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
  }

  const registry = new AgentRegistry(opts.adapters ?? AgentRegistry.builtin(), config);
  await registry.init();

  // The channel reads this process-wide store for its allow-list checks.
  await accessControlStore.load(config.accessControlConfigPath);
  const chatDefaults = new ChatDefaultsStore(config.chatDefaultsPath);
  await chatDefaults.load();
  const sessions = new FileSessionStore(config.sessionsDir, log);

  const runner = new AgentTurnRunner({ registry, sessions, chatDefaults, config, spawn: opts.spawn, env: opts.env });
  const commands = new CommandHandler({ runner, registry, sessions, chatDefaults, access: accessControlStore, config });

  // The channel and the handlers need each other; the hook below binds late.
  let intercept: (message: LarkMessage) => Promise<boolean> = async () => false;
  const channel = new LarkChannel({ interceptBeforeQueue: (message) => intercept(message) });

  const sendReply = (request: ReplyRequest): Promise<ReplySendResult> => sendFeishuReply({
    client: channel.getClient(),
    transport: channel.getLarkTransport(), // read per send: it changes once the long connection is up
    ackReactions: channel.getAckReactions(),
    botMessageTracker: channel.getBotMessageTracker(),
    latestMessageTracker: channel.getLatestMessageTracker(),
  }, request);

  const handlers = createInboundHandlers({
    runner,
    commands,
    config,
    sendReply,
    revokeAck: (messageId) => revokeAckReactionWithTransport(channel.getLarkTransport(), channel.getAckReactions(), messageId, 'no-reply'),
    actionHandlers: [sendMessageHandler({
      sendReply,
      // Credentials, lists, session records and logs never leave the machine. The per-turn directory is NOT
      // protected: it is the agent's scratch space and a natural place for files it produces to send.
      protectedPaths: [config.envPath, config.accessControlConfigPath, config.chatDefaultsPath, config.sessionsDir, path.dirname(config.debugLogPath)],
    })],
    log,
  });
  intercept = handlers.intercept;
  channel.setMessageHandler(handlers.message);

  const housekeeping = async (): Promise<void> => {
    try {
      await sweepStaleTurns(config.turnsDir);
      await sweepInbox(config.inboxDir, { maxAgeMs: config.inboxMaxAgeHours * 3600 * 1000, maxBytes: config.inboxMaxBytes });
    } catch (err) {
      log(`[housekeeping] failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return { channel, registry, runner, sessions, access: accessControlStore, housekeeping };
}
