import fs from 'node:fs/promises';
import path from 'node:path';
import { AgentTurnRunner, chatAreas, outboxDir, protectedPaths, resolveTarget } from '../app/agent-turn-runner.js';
import { CommandHandler } from '../app/command-handler.js';
import { createJobDelivery } from '../app/job-delivery.js';
import { createChatMembership } from '../app/job-membership.js';
import { followUpThread, JOB_FOLLOW_UP_MAX_AGE_MS, registerJobFollowUp, removeJobFollowUps, sweepJobFollowUps } from '../app/job-follow-up.js';
import { JobRunner, jobWorkDir } from '../app/job-runner.js';
import { JobScheduler } from '../app/job-scheduler.js';
import { MemoryService } from '../app/memory-service.js';
import { readOperatorRules } from '../app/operator-rules.js';
import { createInboundHandlers } from '../app/handle-inbound-turn.js';
import type { AppConfig } from '../config.js';
import { buildSessionKey, sessionThreadId } from '../domain/session.js';
import { sweepStaleTurns } from '../infra/actions/action-channel.js';
import { jobActionHandlers } from '../infra/actions/jobs.js';
import { saveMemoryHandler } from '../infra/actions/save-memory.js';
import { inlineImageResolver } from '../infra/actions/inline-images.js';
import { sendMessageHandler } from '../infra/actions/send-message.js';
import type { runAgentProcess } from '../infra/agents/process-runner.js';
import { AgentRegistry } from '../infra/agents/registry.js';
import { revokeAckReactionWithTransport } from '../infra/lark/ack-reactions.js';
import { LarkChannel } from '../infra/lark/channel.js';
import { debugLog } from '../infra/lark/debug-log.js';
import { isDocCommentChat } from '../infra/lark/doc-comment.js';
import { ProgressCards, type ProgressCardClient } from '../infra/lark/progress-card.js';
import { ProgressCot, type ProgressCotClient } from '../infra/lark/progress-cot.js';
import type { LarkMessage } from '../infra/lark/lark-message.js';
import { sendFeishuReply, type ReplyRequest, type ReplySendResult } from '../infra/lark/reply-sender.js';
import { sweepInbox } from '../infra/lark/resource-governance.js';
import { accessControlStore, type AccessControlStore } from '../infra/lark/runtime-access-control.js';
import { BufferJournal } from '../infra/memory/buffer-journal.js';
import { ConversationBuffer } from '../infra/memory/buffer.js';
import { createFlushGate } from '../infra/memory/flush-gate.js';
import { feishuReachable } from '../infra/lark/connection-watch.js';
import { MemoryStore } from '../infra/memory/file.js';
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
  /** Null when memory is turned off. */
  memory: { service: MemoryService; store: MemoryStore; buffer: ConversationBuffer } | null;
  /** Null when scheduling is turned off. The scheduler is started by the entry point once Feishu is connected. */
  jobs: { scheduler: JobScheduler; runner: JobRunner } | null;
  /** The two entry points the channel calls; exposed for tests that feed messages in directly. */
  handlers: ReturnType<typeof createInboundHandlers>;
  /** Removes turn directories left by crashed turns and trims the attachment inbox. */
  housekeeping(): Promise<void>;
  /** For shutdown: closes the progress displays that would otherwise go on showing as running. Never throws. */
  closeProgress(timeoutMs?: number): Promise<void>;
}

/**
 * Composition root: builds every part of the connector and connects them.
 * It prepares local state only — it does not open the Feishu connection.
 */
export async function createApp(opts: AppOptions): Promise<App> {
  const { config } = opts;
  const log = opts.log ?? ((line: string) => { debugLog(line); });

  for (const dir of [config.home, config.sessionsDir, config.inboxDir, config.turnsDir, config.jobsDir, path.dirname(config.debugLogPath),
    ...(config.memoryEnabled ? [config.memoriesDir] : [])]) {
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

  let memory: App['memory'] = null;
  if (config.memoryEnabled) {
    const store = new MemoryStore(config.memoriesDir);
    // Inside the memory directory: protected the way the memory files are, which holds for an agent whose
    // sandbox can deny reads and for no other.
    const buffer = new ConversationBuffer({
      journal: new BufferJournal(path.join(config.memoriesDir, '.buffer'), log),
      // An automatic archive waits for a machine that is awake and online. Off together with the
      // watch on the connection: both go by the same probe, and where that one is no use, neither is this.
      ...(config.connectionWatch ? { gate: createFlushGate({ reachable: feishuReachable }) } : {}),
    });
    const service = new MemoryService({ config, store, buffer, runner, registry, sessions, log });
    service.start();
    memory = { service, store, buffer };
  }

  const commands = new CommandHandler({
    runner, registry, sessions, chatDefaults, access: accessControlStore, config,
    ...(memory ? { memory: memory.service } : {}),
  });

  // The channel and the handlers need each other; the hook below binds late.
  let intercept: (message: LarkMessage, resume: () => Promise<void>) => Promise<boolean> = async () => false;
  const channel = new LarkChannel({
    interceptBeforeQueue: (message, resume) => intercept(message, resume),
    resolveSessionThread: (message) => followUpThread(sessions, message),
    ...(memory
      ? {
          onUserMessageRecorded: (message: LarkMessage) => memory.service.recordUserMessage(message),
          enrichMessage: (message: LarkMessage) => memory.service.enrich(message),
        }
      : {}),
  });

  const sendChatReply = (request: ReplyRequest): Promise<ReplySendResult> => sendFeishuReply({
    client: channel.getClient(),
    transport: channel.getLarkTransport(), // read per send: it changes once the long connection is up
    ackReactions: channel.getAckReactions(),
    botMessageTracker: channel.getBotMessageTracker(),
    latestMessageTracker: channel.getLatestMessageTracker(),
  }, request);
  // A conversation that is a comment thread in a document is answered there, as plain comments.
  const sendReply = (request: ReplyRequest): Promise<ReplySendResult> => (
    isDocCommentChat(request.chat_id) ? channel.replyToDocComment(request) : sendChatReply(request)
  );

  // Pictures an answer names by a local path: checked as `send_message` checks a file, shown inside the answer.
  const inlineImages = inlineImageResolver({ protectedPaths: protectedPaths(config), chatAreas: chatAreas(config), stagingDir: outboxDir(config) });

  // What waits for the network goes by the probe of the watch on the connection, and is off together with it:
  // where that probe is no use, the waiting would be none either.
  const online = config.connectionWatch ? { online: feishuReachable } : {};

  let jobs: App['jobs'] = null;
  if (config.cronEnabled) {
    const membership = createChatMembership({ members: (chatId) => channel.getLarkTransport().getChatMembers(chatId), log });
    const jobRunner = new JobRunner({
      config, runner, registry, log,
      delivery: createJobDelivery({ sendReply, inlineImages, workDir: (job) => jobWorkDir(config.agentCwd, job.meta.id), log, ...online }),
      inlineImages: true,
      loadRules: () => readOperatorRules(config.agentRulesFile),
      // The same rule that decides whether a message is accepted, applied to the job's creator and its chat at run time.
      mayRun: (job) => accessControlStore.allowsMessage(job.meta.created_by, job.meta.target_chat_id),
      // Asked only where the chat is what lets the creator use the bot. Someone allowed by name, the owner,
      // or anyone on an instance open to all loses nothing by leaving a chat, and Feishu is not asked.
      creatorLeft: async (job) => job.meta.created_by !== config.ownerOpenId
        && !accessControlStore.allowsMessage(job.meta.created_by, '')
        && await membership.left(job.meta.target_chat_id, job.meta.created_by),
      followUp: (input) => registerJobFollowUp(sessions, input),
    });
    jobs = { runner: jobRunner, scheduler: new JobScheduler({ config, jobRunner, log, ...online }) };
  }
  const jobActions = jobs
    ? jobActionHandlers({
        // The conversation's agent and model at this moment — what a job created now will keep running on.
        currentTarget: async (ctx) => {
          const record = await sessions.get(buildSessionKey(ctx.chatId, sessionThreadId(ctx)));
          const target = resolveTarget(record, chatDefaults.get(ctx.chatId), config, registry);
          return { agentId: target.agentId, modelName: target.modelName };
        },
        isUsableAgent: (id) => registry.status(id)?.available === true,
        usableAgents: () => registry.statuses().filter((s) => s.available).map((s) => s.id),
        isOwner: (senderId) => Boolean(config.ownerOpenId) && senderId === config.ownerOpenId,
        // The conversations under the task's reports go first: they run in the directory that is about to be removed.
        clearWorkDir: async (jobId) => {
          await removeJobFollowUps(config.sessionsDir, jobId);
          await jobs!.runner.clearWorkDir(jobId);
        },
        startRun: (jobId) => {
          if (jobs!.runner.isRunning(jobId)) return 'already-running';
          void jobs!.runner.run(jobId, 'manual');
          return 'started';
        },
      })
    : [];

  const progressMode = config.progressMode;
  const progressCot = progressMode === 'cot'
    ? new ProgressCot({ client: () => channel.getClient() as unknown as ProgressCotClient, log })
    : null;
  const progressCards = progressMode === 'card' || progressMode === 'cot'
    ? new ProgressCards({
        client: () => channel.getClient() as unknown as ProgressCardClient,
        sendReply,
        // For an app that may not create card entities: the card of an ordinary card message is replaced.
        patchCard: (messageId, card) => channel.getLarkTransport().updateCard({ messageId, card }),
        log,
      })
    : null;

  const handlers = createInboundHandlers({
    runner,
    commands,
    config,
    sendReply,
    editMessage: (messageId, text) => channel.getLarkTransport().editMessage({ messageId, text }),
    ...(progressCards ? { progressCard: { open: (target, view) => progressCards.open(target, view), update: (id, view) => progressCards.update(id, view) } } : {}),
    ...(progressCot ? { progressCot: { open: (target, view) => progressCot.open(target, view), update: (id, view) => progressCot.update(id, view) } } : {}),
    ...(progressMode === 'off' ? { progressOff: true } : {}),
    revokeAck: (messageId) => revokeAckReactionWithTransport(channel.getLarkTransport(), channel.getAckReactions(), messageId, 'no-reply'),
    acknowledge: (message) => channel.acknowledge(message),
    ...(memory ? { memory: memory.service } : {}),
    ...online,
    inlineImages,
    actionHandlers: [sendMessageHandler({
      sendReply,
      // Credentials, lists, session records and logs never leave the machine. The per-turn directory is NOT
      // protected: it is the agent's scratch space and a natural place for files it produces to send.
      // Memory holds other people's private profile lines, so it is protected too.
      // Job files hold other people's prompts.
      protectedPaths: protectedPaths(config),
      // Other chats' attachments, work directories and turn directories: a turn sends only from its own.
      chatAreas: chatAreas(config),
      // Uploads read a copy made right after the check, so nothing an agent does to the path afterwards changes what is sent.
      stagingDir: outboxDir(config),
    }), ...(memory ? [saveMemoryHandler({ store: memory.store })] : []), ...jobActions],
    log,
  });
  intercept = handlers.intercept;
  channel.setMessageHandler(handlers.message);

  const housekeeping = async (): Promise<void> => {
    try {
      await sweepStaleTurns(config.turnsDir);
      // Copies left behind by a send that was cut off by a crash.
      await sweepStaleTurns(outboxDir(config), undefined, 'send-');
      await sweepInbox(config.inboxDir, { maxAgeMs: config.inboxMaxAgeHours * 3600 * 1000, maxBytes: config.inboxMaxBytes });
      await sweepJobFollowUps(config.sessionsDir, JOB_FOLLOW_UP_MAX_AGE_MS);
    } catch (err) {
      log(`[housekeeping] failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const closeProgress = async (timeoutMs?: number): Promise<void> => { await progressCot?.shutdown(timeoutMs); };
  return { channel, registry, runner, sessions, access: accessControlStore, memory, jobs, handlers, housekeeping, closeProgress };
}
