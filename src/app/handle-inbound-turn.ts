import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { chatDirName } from '../domain/chat-files.js';
import { parseCommand } from '../domain/commands.js';
import { buildSessionKey, DOC_COMMENT_CHAT_TYPE, sessionThreadId } from '../domain/session.js';
import {
  createActionChannel, readActions, type ActionChannel, type ActionContext, type ActionHandler,
} from '../infra/actions/action-channel.js';
import type { InlineImageResolver } from '../infra/actions/inline-images.js';
import type { LarkMessage } from '../infra/lark/lark-message.js';
import type { ReplyRequest, ReplySendResult } from '../infra/lark/reply-sender.js';
import { readOperatorRules } from './operator-rules.js';
import { createPatience, networkFailureKind } from './send-patience.js';
import type { AgentTurnRunner, TurnOutcome } from './agent-turn-runner.js';
import type { CommandHandler } from './command-handler.js';
import { ProgressReporter, renderProgressText, type ProgressHandle, type ProgressView } from './progress-reporter.js';
import { commandBrief, displayStepDetail } from './step-detail.js';
import { buildChatPrompt, NO_REPLY_SENTINEL } from './prompt-builder.js';
import { agentLabel, runtimeFooter, usageDetail } from './turn-summary.js';

export interface InboundDeps {
  runner: AgentTurnRunner;
  commands: CommandHandler;
  config: Pick<AppConfig, 'turnsDir' | 'inboxDir' | 'agentRulesFile' | 'progressFirstDelayMs' | 'progressMaxUpdates' | 'progressMinIntervalMs' | 'progressStepDetail'>;
  /** Present when memory is on: lets the handler record agent answers and reset what counts as already sent. */
  memory?: {
    recordBotReply(chatId: string, threadId: string | undefined, text: string): void;
    resetInjection(chatId: string, threadId?: string): void;
    requiredVisibility(message: LarkMessage): { policy: string; senderId?: string } | null;
  };
  sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
  /** Rewrites a text message the bot sent earlier. Without it the progress message is sent once and left as it is. */
  editMessage?: (messageId: string, text: string) => Promise<void>;
  /**
   * Shows progress as a card that can be rewritten any number of times. `open` resolves with null when
   * no card is on screen; progress is then a text message, as it is when this is absent.
   */
  progressCard?: {
    open(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null>;
    update(id: string, view: ProgressView): Promise<void>;
  };
  /**
   * Shows progress in the chat's own "thinking" bubble. Tried first; `open` resolves with null when
   * no bubble is on screen, and progress is then a card or a text message.
   */
  progressCot?: {
    open(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null>;
    update(id: string, view: ProgressView): Promise<void>;
  };
  /** No progress is shown at all. */
  progressOff?: boolean;
  /** Removes the "working on it" reaction from a message that will get no reply. */
  revokeAck: (messageId: string) => void;
  /**
   * Puts the "working on it" reaction on a message that did not get one when it arrived: a group
   * message that did not mention the bot, once it turns out the agent is working on it.
   */
  acknowledge?: (message: LarkMessage) => void;
  actionHandlers: ActionHandler[];
  /**
   * Checks the local images an answer names as `![caption](path)`, so the answer can show them in place.
   * Without it such an image is dropped from the answer, as it always was.
   */
  inlineImages?: InlineImageResolver;
  log?: (line: string) => void;
  /**
   * Whether Feishu can be reached. An answer that could not be sent because the network was not there
   * waits for this before it is sent again; without it the wait is by time alone.
   */
  online?: () => Promise<boolean>;
  /** For tests: how the waits between two attempts to send an answer are spent, and the clock they go by. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const MAX_ERROR_CHARS = 300;
/**
 * The commands a comment thread in a document takes. The rest act on things a comment thread does not
 * have (a chat's default agent, its memory commands, the allowlist) or would answer at a length a
 * comment is no place for.
 */
const COMMENT_COMMANDS = new Set(['agent-switch', 'stop', 'invalid']);
const COMMENT_COMMANDS_NOTE = '评论里只支持两种指令：/<agent>[:模型] 加上要问的内容（指定这条评论串由谁回答），和 /stop（终止正在进行的回答）。其他指令请到和我的聊天里用。';

export { sessionThreadId } from '../domain/session.js';

function imagePathsOf(message: LarkMessage): string[] {
  if (message.imagePaths?.length) return message.imagePaths;
  return message.imagePath ? [message.imagePath] : [];
}

function clip(text: string | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= MAX_ERROR_CHARS ? flat : `${flat.slice(0, MAX_ERROR_CHARS)}…`;
}

/** What the user is told when a turn did not produce an answer. Null means: say nothing. */
function failureReply(outcome: TurnOutcome): string | null {
  const agent = outcome.agentDisplayName;
  switch (outcome.failure) {
    case 'aborted': return null; // the /stop command already answered
    case 'timeout': return `${agent} 这一轮运行超时，已终止（${clip(outcome.errorSummary)}）。可以把任务拆小后再试。`;
    case 'empty-output': return `${agent} 运行结束，但没有任何输出。可以换个说法再试一次。`;
    case 'auth': return `${agent} 需要重新登录：请 owner 在本机重新登录这个命令行工具后再试。`;
    case 'rate-limit': return `${agent} 当前被限流或额度已用完，请稍后再试。`;
    case 'agent-unavailable': return `${agent} 当前不可用：${clip(outcome.errorSummary)}。可以用 /agent 查看并切换到其他 agent。`;
    case 'spawn': return `无法启动 ${agent}：${clip(outcome.errorSummary)}`;
    default: return `${agent} 运行失败：${clip(outcome.errorSummary) || '原因未知'}`;
  }
}

/**
 * The two entry points the channel calls for an inbound message:
 * `intercept` (before the queue — in-chat commands) and `message` (inside the per-conversation queue).
 */
/** Commands that may wait for an agent's summary: carried out in the background, so the chat is not held up meanwhile. */
const SLOW_COMMANDS: ReadonlySet<string> = new Set(['agent-switch', 'compact', 'new', 'flush']);

export function createInboundHandlers(deps: InboundDeps): {
  /**
   * True when the message was a command and is taken care of. `resume` sends the message on through the
   * rest of the channel's pipeline; a switch that carries a message calls it once the switch is in effect.
   */
  intercept: (message: LarkMessage, resume?: () => Promise<void>) => Promise<boolean>;
  message: (message: LarkMessage) => Promise<void>;
  /** Resolves when no command is still being carried out in the background. */
  settled: () => Promise<void>;
} {
  const log = deps.log ?? (() => {});
  const handlersByType = new Map(deps.actionHandlers.map((h) => [h.type, h]));
  const isDocComment = (message: LarkMessage): boolean => message.chatType === DOC_COMMENT_CHAT_TYPE;
  /** The actions a turn for this message is offered. */
  const actionsFor = (message: LarkMessage): ActionHandler[] => (
    isDocComment(message) ? deps.actionHandlers.filter((h) => !h.chatOnly) : deps.actionHandlers
  );

  /** Sends and never throws. Resolves with the ids of the messages that went out, or null when the send failed. */
  const sendForIds = async (request: ReplyRequest): Promise<string[] | null> => {
    try {
      const result = await deps.sendReply(request);
      if (result.isError) log(`[inbound] reply failed: ${result.errorText ?? result.statusText}`);
      return result.isError ? null : result.messageIds ?? [];
    } catch (err) {
      log(`[inbound] reply failed: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };
  const safeSend = async (request: ReplyRequest): Promise<boolean> => (await sendForIds(request)) !== null;

  /**
   * Sends what a turn ends with — its answer, or the notice that it failed — and does not give up because
   * the network was not there at that moment: a laptop is often between networks, or just awake, when a
   * long turn ends. It waits until Feishu can be reached and sends again. Every part carries a fixed id of
   * this one send, so a part that did arrive is not delivered a second time. Never throws; false when it
   * was not delivered. Waiting holds this message's handler, and so the chat's next message, in order.
   */
  const sendPatiently = async (request: ReplyRequest, what: string): Promise<boolean> => {
    // The map keeps what Feishu confirmed: a part that arrived is not sent again, however late the rest goes out.
    const keyed: ReplyRequest = { ...request, idempotencyKey: `turn:${randomUUID()}`, delivered: new Map() };
    const patience = createPatience({ online: deps.online, sleep: deps.sleep, now: deps.now });
    let waiting = false;
    for (;;) {
      let failure: unknown;
      let text: string;
      try {
        const result = await deps.sendReply(keyed);
        if (!result.isError) {
          if (waiting) log(`[inbound] ${what} went out ${Math.round(patience.waitedMs() / 1000)}s late: the network was not there when it was ready`);
          return true;
        }
        text = result.errorText ?? result.statusText;
        failure = text;
      } catch (err) {
        text = err instanceof Error ? err.message : String(err);
        failure = err;
      }
      const network = networkFailureKind(failure);
      if (!network) {
        log(`[inbound] reply failed: ${text}`);
        return false;
      }
      if (!waiting) log(`[inbound] ${what} could not be sent (${clip(text)}); it is sent once the network is back`);
      waiting = true;
      const next = await patience.afterFailure(network);
      if (next !== 'again') {
        const why = next === 'too-long' ? 'there was no network for too long' : 'it may have arrived, and sending it again now could deliver it twice';
        log(`[inbound] ${what} was not delivered: ${why} (${clip(text)})`);
        return false;
      }
    }
  };

  const routed = (message: LarkMessage, text: string): ReplyRequest => ({
    chat_id: message.chatId,
    text,
    reply_to: message.messageId,
    ...(message.threadId ? { thread_id: message.threadId } : {}),
  });

  const readRules = (): Promise<string | null> => readOperatorRules(deps.config.agentRulesFile);

  /** The chat's own attachment directory, once something has been stored in it. */
  const chatInboxDirs = async (chatId: string): Promise<string[]> => {
    const dir = path.join(deps.config.inboxDir, chatDirName(chatId));
    const isDirectory = await fs.stat(dir).then((s) => s.isDirectory(), () => false);
    return isDirectory ? [dir] : [];
  };

  /** The directories a turn may send files from: its work directory, its own turn directory, what else its agent was given, the chat's attachments. */
  const ownDirsOf = async (channel: ActionChannel, message: LarkMessage, outcome: TurnOutcome): Promise<string[]> => (
    [...new Set([outcome.cwd, channel.dir, ...(outcome.grantedDirs ?? []), ...await chatInboxDirs(message.chatId)])]
  );

  /** A comment thread takes no id for what is written into it, so a repeat there could not be told from a second answer: one attempt, as before. */
  const endOfTurn = (message: LarkMessage, request: ReplyRequest, what: string): Promise<boolean> => (
    isDocComment(message) ? safeSend(request) : sendPatiently(request, what)
  );

  /**
   * Sends the agent's answer. The pictures it names by a local path are checked as files the turn asks
   * to send and go out inside the answer. Never at the read-only tier or in a comment thread, which
   * cannot send files either.
   */
  const sendAnswer = async (request: ReplyRequest, channel: ActionChannel, message: LarkMessage, outcome: TurnOutcome): Promise<boolean> => {
    const resolved = deps.inlineImages && outcome.sandbox !== 'read-only' && !isDocComment(message)
      ? await deps.inlineImages(outcome.text, { cwd: outcome.cwd, ownDirs: await ownDirsOf(channel, message, outcome) }).catch((err) => {
          log(`[inbound] images of the answer to ${message.messageId} were not checked: ${err instanceof Error ? err.message : String(err)}`);
          return null;
        })
      : null;
    try {
      if (resolved?.problems.length) log(`[inbound] ${resolved.problems.length} image(s) of the answer to ${message.messageId} not sent: ${resolved.problems.map((p) => clip(p)).join(' | ')}`);
      // The copies of the pictures stay until the answer is out, however long that takes.
      return await endOfTurn(message, resolved?.images.length ? { ...request, inlineImages: resolved.images } : request, `the answer to ${message.messageId}`);
    } finally {
      await resolved?.cleanup();
    }
  };

  const runActions = async (channel: ActionChannel, message: LarkMessage, outcome: TurnOutcome): Promise<void> => {
    const { actions, rejected } = await readActions(channel);
    const problems = rejected.map((r) => r.reason);
    const notices: string[] = [];
    const ctx: ActionContext = {
      chatId: message.chatId,
      ...(message.chatType ? { chatType: message.chatType } : {}),
      ...(message.threadId ? { threadId: message.threadId } : {}),
      ...(message.sessionThread ? { sessionThread: message.sessionThread } : {}),
      replyTo: message.messageId,
      senderId: message.senderId,
      cwd: outcome.cwd,
      currentImagePaths: imagePathsOf(message),
      ownDirs: await ownDirsOf(channel, message, outcome),
    };
    for (const action of actions) {
      const handler = handlersByType.get(action.type);
      if (!handler) {
        problems.push(`no handler for action "${action.type}"`);
        continue;
      }
      try {
        const result = await handler.handle(action, ctx);
        if (!result.ok) problems.push(result.message);
        else if (result.notice) notices.push(result.notice);
      } catch (err) {
        problems.push(err instanceof Error ? err.message : String(err));
      }
    }
    // What the connector did, in its own words: the agent's reply only says what it asked for.
    if (notices.length) await safeSend({ ...routed(message, notices.join('\n\n')), routing: 'standalone' });
    if (problems.length) {
      log(`[inbound] ${problems.length} action problem(s) for message ${message.messageId}: ${problems.map((p) => clip(p)).join(' | ')}`);
      await safeSend({ ...routed(message, `有 ${problems.length} 个附加动作没有执行：\n${problems.map((p) => `- ${clip(p)}`).join('\n')}`), routing: 'standalone' });
    }
  };

  const background = new Set<Promise<void>>();
  const handlers = {
    async intercept(message: LarkMessage, resume?: () => Promise<void>): Promise<boolean> {
      if (message.messageType === 'reaction') return false;
      // Only the user's own words can carry a command — never quoted or enriched content.
      const command = parseCommand(message.currentUserText ?? message.text, deps.commands.agentIds());
      if (!command) return false;
      if (isDocComment(message) && !COMMENT_COMMANDS.has(command.kind)) {
        await safeSend({ ...routed(message, COMMENT_COMMANDS_NOTE), routing: 'standalone' });
        return true;
      }
      if (command.kind === 'ask') {
        // A question, not a change to the conversation: it goes the way of a message (acknowledged, its
        // attachments fetched, recorded, queued), marked with who is asked and reduced to the question.
        message.askAgents = command.targets;
        message.text = command.message;
        message.currentUserText = command.message;
        await (resume ?? (() => handlers.message(message)))();
        return true;
      }
      const carryOut = async (): Promise<void> => {
        let reply: string;
        let continueWith: string | undefined;
        try {
          ({ reply, continueWith } = await deps.commands.handle(command, {
            chatId: message.chatId, threadId: sessionThreadId(message), senderId: message.senderId,
            chatType: message.chatType, messageId: message.messageId, timestampMs: message.timestampMs ?? Date.now(),
            notify: async (text) => { await safeSend({ ...routed(message, text), routing: 'standalone' }); },
          }));
        } catch (err) {
          log(`[inbound] command failed: ${err instanceof Error ? err.message : String(err)}`);
          reply = '这条指令执行失败，请稍后再试。';
        }
        // Standalone: a command reply must not count as the answer to a turn that is still running.
        if (reply) await safeSend({ ...routed(message, reply), routing: 'standalone' });
        if (continueWith === undefined) return;
        // A switch that carried a message: the switch is done, and what is left of the line is an ordinary
        // message for the agent the conversation now uses. It goes on through the queue like any other.
        message.text = continueWith;
        message.currentUserText = continueWith;
        await (resume ?? (() => handlers.message(message)))();
      };
      if (!SLOW_COMMANDS.has(command.kind)) {
        await carryOut();
        return true;
      }
      // A switch, a compaction, /new or /flush can take minutes while an agent writes a summary. The channel
      // hands over one message of a chat at a time, so waiting here would hold back everything else in the
      // chat — including the /stop that is meant to cancel this very command. It runs on its own instead.
      const work: Promise<void> = carryOut()
        .catch((err) => log(`[inbound] command ${command.kind} failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => background.delete(work));
      background.add(work);
      return true;
    },

    async settled(): Promise<void> {
      while (background.size > 0) await Promise.allSettled([...background]);
    },

    async message(message: LarkMessage): Promise<void> {
      const asked = message.askAgents ?? [];
      if (asked.length === 0) {
        await runTurn(message);
        return;
      }
      const key = buildSessionKey(message.chatId, sessionThreadId(message));
      // Asking the agent the conversation is with anyway is an ordinary turn of it, with everything that is its own.
      const own = await deps.runner.conversationAgent(message.chatId, sessionThreadId(message));
      const targets = asked.map((target) => (target.agentId === own && !target.model ? undefined : target));
      // The acknowledgement of a message nobody addressed to the bot is put on once, whoever starts to work first.
      const ack = { pending: message.unmentionedGroupTrigger === true };
      let replied = false;
      // The conversation is held from the first agent to the last: it is busy in between as well, other
      // turns wait, and /stop ends the question, not just the agent that happens to be at work.
      // One after another: the agents of a conversation work on the same files.
      await deps.runner.holdSession(key, async (hold) => {
        for (const target of targets) {
          if (hold.stopped) break;
          const result = await runTurn(message, target, { keepAck: true, held: true, ack });
          replied = replied || result === 'replied';
          if (result === 'stopped') break;
        }
      });
      // No answer and no explanation went out, so nothing has taken the acknowledgement off the message.
      if (!replied) deps.revokeAck(message.messageId);
    },
  };

  /**
   * One turn for one message: on the conversation's agent, or, with `side`, on an agent asked on the
   * side. Resolves with what came of it: 'replied' (an answer or an explanation went out), 'silent'
   * (nothing was sent), 'stopped' (/stop).
   */
  async function runTurn(
    message: LarkMessage, side?: { agentId: string; model?: string },
    opts: { keepAck?: boolean; held?: boolean; ack?: { pending: boolean } } = {},
  ): Promise<'replied' | 'silent' | 'stopped'> {
    {
      // An emoji on one of the bot's replies is a turn too, but one the agent may answer with silence:
      // nothing is sent unless the agent produced a real reply.
      const isReaction = message.messageType === 'reaction';
      const releaseAck = (): void => { if (!opts.keepAck) deps.revokeAck(message.messageId); };
      let result: 'replied' | 'silent' | 'stopped' = 'silent';

      const rules = await readRules();
      let channel: ActionChannel | null = null;
      // What a step ran on is for the person who asked. In a group everybody reads along, and what is
      // taken out of a command is only what looks like a secret: there a command is shown as the
      // programs it runs, and nothing else of a step.
      const configured = deps.config.progressStepDetail;
      const level = configured === 'auto' ? (message.chatType === 'p2p' ? 'detail' : 'commands') : configured;
      const home = os.homedir();
      const detailOf = level === 'detail'
        ? (detail: string): string => displayStepDetail(detail, { home })
        : level === 'commands'
          ? (detail: string, kind: 'command' | undefined): string => (kind === 'command' ? commandBrief(detail) : '')
          : null;
      /** What the progress message is. */
      let surface: 'cot' | 'card' | 'text' = 'text';
      const progress = new ProgressReporter({
        firstDelayMs: deps.config.progressFirstDelayMs,
        // A comment thread is no place for a status line: every update would be one more comment.
        maxUpdates: deps.progressOff || isReaction || isDocComment(message) ? 0 : deps.config.progressMaxUpdates,
        minIntervalMs: deps.config.progressMinIntervalMs,
        ...(detailOf ? { detailOf } : {}),
        send: async (view) => {
          // A plain reply to the message, as the first message of a text answer is. No thread id: with one, a
          // raw message is sent "in thread", which under a quote-reply in an ordinary chat would open a topic.
          // A reply to a message that is in a topic stays in that topic by itself.
          const { chat_id, reply_to } = routed(message, '');
          // The bubble has to be told to stay in a topic. Only in a real one: a conversation that
          // goes by a message id is a chain of quote-replies, where "in the topic" would open one.
          const topic = message.threadId && !message.threadId.startsWith('om_') ? message.threadId : null;
          const bubble = deps.progressCot
            ? await deps.progressCot.open({ chat_id, ...(reply_to ? { reply_to } : {}), ...(topic ? { thread_id: topic } : {}) }, view).catch(() => null)
            : null;
          if (bubble) {
            surface = 'cot';
            return bubble;
          }
          const card = deps.progressCard
            ? await deps.progressCard.open({ chat_id, ...(reply_to ? { reply_to } : {}) }, view).catch(() => null)
            : null;
          if (card) {
            surface = 'card';
            return card;
          }
          // Plain text on purpose: that is the form that can be rewritten in place afterwards.
          const ids = await sendForIds({ ...routed(message, renderProgressText(view)), routing: 'standalone', format: 'text' });
          const id = deps.editMessage ? ids?.[0] ?? null : null;
          return id ? { id, unlimited: false } : null;
        },
        edit: async (id, view) => {
          try {
            if (surface === 'cot') await deps.progressCot?.update(id, view);
            else if (surface === 'card') await deps.progressCard?.update(id, view);
            else await deps.editMessage?.(id, renderProgressText(view));
          } catch (err) {
            log(`[inbound] progress update failed: ${err instanceof Error ? err.message : String(err)}`);
            throw err;
          }
        },
      });

      try {
        // Keyed by conversation: an agent that keeps the directories it was given needs one that still exists on later turns.
        const offered = actionsFor(message).filter((h) => !side || !h.conversationAgentOnly);
        channel = await createActionChannel(deps.config.turnsDir, offered, buildSessionKey(message.chatId, sessionThreadId(message)));
        const actionChannel = channel;
        const images = imagePathsOf(message);
        // Every turn, not only when this message has attachments: a file sent earlier stays readable.
        const inboxDirs = await chatInboxDirs(message.chatId);
        progress.start();
        let turnAgent: string | null = null;
        // Shared by the turns of one message when there are several: the message is acknowledged once.
        const lateAck = opts.ack ?? { pending: message.unmentionedGroupTrigger === true };
        const outcome = await deps.runner.runChatTurn({
          chatId: message.chatId,
          threadId: sessionThreadId(message),
          ...(side ? { side } : {}),
          ...(opts.held ? { held: true } : {}),
          // What was said, for the other agents of the conversation to be told. An emoji says nothing.
          ...(isReaction ? {} : { userText: message.currentUserText ?? message.text }),
          buildPrompt: (ctx) => {
            // Known from here on: which agent this turn runs on, and the model it was asked to use.
            turnAgent = ctx.agentId;
            progress.setLabel(agentLabel(ctx.agentId, ctx.model));
            return buildChatPrompt({
              message,
              agentDisplayName: ctx.agentDisplayName,
              newSession: ctx.newSession,
              rulesText: ctx.injectRules ? rules : null,
              handoff: ctx.handoff,
              ...(ctx.job ? { job: ctx.job } : {}),
              ...(ctx.side ? { side: ctx.side } : {}),
              ...(ctx.lastExchange ? { lastExchange: ctx.lastExchange } : {}),
              ...(ctx.consultations ? { consultations: ctx.consultations } : {}),
              // What memory left out as "already given" was given to the conversation's agent, not to this one.
              ...(ctx.side ? { fullMemory: true } : {}),
              actionInstructions: ctx.sandbox === 'read-only' || offered.length === 0 ? null : actionChannel.promptInstructions,
              ...(deps.inlineImages && ctx.sandbox !== 'read-only' && !isDocComment(message) ? { inlineImages: true } : {}),
              imageInput: ctx.imageInput,
            });
          },
          imagePaths: images,
          extraWritableDirs: [actionChannel.dir],
          conversationDir: actionChannel.conversationDir,
          extraReadableDirs: inboxDirs,
          visibility: deps.memory?.requiredVisibility(message) ?? null,
          env: actionChannel.env,
          scratchDir: actionChannel.dir,
          onEvent: (event) => {
            // A message nobody addressed to the bot was not acknowledged on arrival. The first tool call
            // is the first sign that it will be answered: an agent that stays silent, or answers at once,
            // never makes one.
            if (lateAck.pending && event.kind === 'tool' && event.phase === 'start') {
              lateAck.pending = false;
              deps.acknowledge?.(message);
            }
            // The agent names the model it really runs on, which also tells what "default" was.
            if (event.kind === 'session' && event.model && turnAgent) progress.setLabel(agentLabel(turnAgent, event.model));
            progress.onEvent(event);
          },
        });
        // Closed before the answer goes out, so the chat reads: progress ended, then the answer.
        await progress.finish(outcome.ok ? 'done' : outcome.failure === 'aborted' ? 'stopped' : 'failed');
        log(`[inbound] turn done message=${message.messageId} chat=${message.chatId} agent=${outcome.agentId} model=${outcome.model ?? 'default'}`
          + ` ok=${outcome.ok}${outcome.failure ? ` failure=${outcome.failure}` : ''} new_session=${outcome.newSession}`
          + ` context_reset=${outcome.contextReset} ${usageDetail(outcome.usage)} ms=${outcome.durationMs}`
          + (outcome.failure ? ` error=${clip(outcome.errorSummary)}` : ''));

        if (outcome.failure === 'aborted') result = 'stopped';
        if (outcome.ok) {
          if (outcome.text.trim() === NO_REPLY_SENTINEL) {
            releaseAck();
          } else {
            const prefix = outcome.contextReset ? '（之前的会话无法续上，上下文已重置。）\n\n' : '';
            // An answer from an agent asked on the side says whose it is: the conversation is not with that agent.
            const name = outcome.side ? `[${outcome.agentId}]` : '';
            // The reply sender picks the form: short answers as plain text, structured ones as a card.
            // Only cards show the footer (agent:model · time · tokens); /agent tells the user the agent and model at any time.
            const delivered = await sendAnswer({ ...routed(message, `${name ? `${name}\n` : ''}${prefix}${outcome.text}`), runtimeFooter: runtimeFooter(outcome) }, actionChannel, message, outcome);
            // Nothing will answer this message any more: it does not go on showing as being worked on.
            if (!delivered) releaseAck();
            deps.memory?.recordBotReply(message.chatId, sessionThreadId(message), `${name ? `${name} ` : ''}${outcome.text}`);
            result = 'replied';
          }
        } else {
          const text = isReaction ? null : failureReply(outcome);
          if (text === null) {
            if (outcome.failure !== 'aborted') log(`[inbound] no reply for ${message.messageId}: ${outcome.failure} ${clip(outcome.errorSummary)}`);
            releaseAck();
          } else {
            if (!await endOfTurn(message, routed(message, text), `the notice that the turn for ${message.messageId} failed`)) releaseAck();
            result = 'replied';
          }
        }

        // Memory blocks sent with a turn that failed or lost its session may never have reached the agent:
        // send them in full next time.
        if (!outcome.ok || outcome.contextReset) deps.memory?.resetInjection(message.chatId, sessionThreadId(message));

        // Actions only count when the agent ran to a normal end, and never at the read-only tier.
        if ((outcome.ok || outcome.failure === 'empty-output') && outcome.sandbox !== 'read-only') {
          await runActions(actionChannel, message, outcome);
        }
      } catch (err) {
        log(`[inbound] turn failed for message ${message.messageId}: ${err instanceof Error ? err.message : String(err)}`);
        await progress.finish('failed');
        deps.memory?.resetInjection(message.chatId, sessionThreadId(message));
        if (!isReaction) {
          await safeSend(routed(message, '处理这条消息时出错了，请稍后再试。'));
          result = 'replied';
        }
      } finally {
        progress.stop();
        await channel?.cleanup().catch(() => undefined);
      }
      return result;
    }
  }
  return handlers;
}
