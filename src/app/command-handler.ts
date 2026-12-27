import type { AppConfig } from '../config.js';
import { ASK_USAGE, type Command } from '../domain/commands.js';
import { isSafeModelName, MAX_MODEL_NAME_LENGTH } from '../domain/model-name.js';
import { buildSessionKey, emptySession, resumableSessionId, withNewSession, type SessionRecord, buildSideSessionKey } from '../domain/session.js';
import type { AgentRegistry, AgentStatus } from '../infra/agents/registry.js';
import type { ChatDefaultsStore } from '../infra/store/chat-defaults.js';
import type { FileSessionStore } from '../infra/store/session-store.js';
import { resolveTarget, type AgentTurnRunner } from './agent-turn-runner.js';

/** The part of the access-control store that /access needs. */
export type AccessListName = 'allowed_user_ids' | 'allowed_chat_ids' | 'group_no_mention_chat_ids';
export interface AccessControl {
  snapshot(): Record<AccessListName, string[]>;
  mutate(args: { action: 'add' | 'remove'; list: AccessListName; value: string; updatedBy: string }):
    Promise<{ changed: boolean; snapshot: Record<AccessListName, string[]> }>;
}

export interface CommandContext {
  chatId: string;
  threadId?: string;
  senderId: string;
  /** 'p2p' or 'group'; decides whether private memory may be shown. */
  chatType?: string;
  /** The command message itself; /new uses it as the conversation cut. */
  messageId?: string;
  timestampMs?: number;
  /** Sends an interim note to the chat when a command will take a while. */
  notify?: (text: string) => Promise<void>;
}

/** The memory operations the commands need. Absent when memory is turned off. */
export interface MemoryCommands {
  hasBuffered(chatId: string, threadId?: string): boolean;
  flush(chatId: string, opts: {
    threadId?: string; reason: 'manual' | 'new_session' | 'agent_switch'; summaryOverride?: string; mainOnly?: boolean; forHandoff?: boolean;
    /** The summary run counts as a turn of this session (so /stop reaches it) and has this time limit. */
    sessionKey?: string; timeoutMs?: number;
  }): Promise<{ status: 'flushed' | 'empty' | 'busy' | 'failed'; summary?: string; messageCount?: number; reason?: string; aborted?: boolean }>;
  resetInjection(chatId: string, threadId?: string): void;
  listOwnMemory(userId: string, includePrivate: boolean): Promise<Array<{ tier: 'public' | 'private'; hash: string; text: string }>>;
  /** What of a chat waits to be archived, and why it has not been. */
  archiveState?(chatId: string): { pending: number; waitingFor?: string; lastFailure?: { at: number; reason: string }; nextAttemptAt?: number };
  forget(userId: string, tier: 'public' | 'private', hash: string, promoteToRule: boolean): Promise<{ removed: boolean; ruleAdded: boolean; warning?: string }>;
}

/** Fixed instruction given to the outgoing agent when a conversation is handed to another agent. */
export const HANDOFF_PROMPT = [
  'This conversation is about to be continued by a different assistant that has not seen any of it.',
  'Write a handoff summary for that assistant, in the language the user has been using.',
  'Cover: what the user wants, what has been done so far, decisions and constraints that still apply, files or resources involved, and what is still open.',
  'Keep it under 1500 characters. Output only the summary itself, with no preamble and no tool use.',
].join('\n');

/** Fixed instruction given to the agent when its own session is to be replaced by a summary of it. */
export const COMPACT_PROMPT = [
  'This conversation has grown long. It is about to be continued in a fresh session that starts with nothing but a summary of it.',
  'Write that summary, in the language the user has been using.',
  'Cover: what the user wants, what has been done so far, decisions and constraints that still apply, files or resources involved, and what is still open.',
  'Keep it under 3000 characters. Output only the summary itself, with no preamble and no tool use.',
].join('\n');

const HANDOFF_MAX_CHARS = 4000;
const BUSY = '当前有任务在运行，请先 /stop，再执行这条指令。';
const MEMORY_OFF = '记忆功能未开启。';
const ACCESS_LISTS: Record<string, { list: AccessListName; label: string; prefix: string }> = {
  user: { list: 'allowed_user_ids', label: '允许的用户', prefix: 'ou_' },
  chat: { list: 'allowed_chat_ids', label: '允许的群', prefix: 'oc_' },
  'no-mention': { list: 'group_no_mention_chat_ids', label: '免 @ 的群', prefix: 'oc_' },
};
/** Stands for the group the command is sent in, in place of its id. */
const ACCESS_CURRENT = 'current';
const ACCESS_USAGE = `用法：/access 查看名单；/access add|remove user <ou_…>；/access add|remove chat <oc_…>；/access add|remove no-mention <oc_…>。在群里可以用 ${ACCESS_CURRENT} 代替这个群的 id，例如 /access add chat ${ACCESS_CURRENT}。`;

const UNSAFE_MODEL_NAME = `这个模型名不能用：模型名不能以 - 开头，不能包含控制字符，长度不超过 ${MAX_MODEL_NAME_LENGTH} 个字符。`;

const HELP = [
  '可用指令：',
  '/agent — 查看当前 agent 和可用 agent',
  '/handoff <agent> — 切换 agent，先由当前 agent 总结交接，带着上下文',
  '/switch <agent> — 切换 agent，不继承上下文',
  '/handoff <agent> <内容>、/switch <agent> <内容> — 切换后直接把内容交给新 agent',
  '/<agent> <内容> — /handoff <agent> <内容> 的简写：斜杠后面直接写 agent 的 id',
  '/ask <agent> <内容> — 只问这个 agent 一次，会话仍由当前 agent 负责；可以一次问几个（/ask a,b 内容）',
  '以上三种写法里，agent 都可以写成 <agent>:<模型> 同时指定模型',
  '/model — 查看当前模型和别名',
  '/model <名字> — 设定当前 agent 的模型；/model reset 恢复默认',
  '/new — 归档当前对话并开新会话，摘要会带给新会话',
  '/compact — 压缩上下文：写一份摘要，换一个从摘要开始的新会话，agent 和模型不变',
  '/flush — 把当前对话立即归档进记忆，会话不变',
  '/memory — 查看机器人记住的关于你的内容',
  '/forget <编号> — 删除一条记忆；加 --private 删私密层的，加 --rule 同时加入隐私规则',
  '/stop — 终止正在运行的这一轮',
  '/access — 查看或修改名单（仅 owner）',
  '/help — 显示本说明',
].join('\n');

/**
 * Handles in-chat commands. Commands bypass the message queue, so every handler here
 * must be safe to run while a turn for the same conversation is in flight.
 */
export class CommandHandler {
  private readonly runner: AgentTurnRunner;
  private readonly registry: AgentRegistry;
  private readonly sessions: FileSessionStore;
  private readonly chatDefaults: ChatDefaultsStore;
  private readonly access: AccessControl;
  private readonly memory: MemoryCommands | null;
  private readonly config: Pick<AppConfig, 'defaultAgent' | 'agentCwd' | 'handoffTimeoutMs' | 'ownerOpenId'>;

  constructor(deps: {
    runner: AgentTurnRunner; registry: AgentRegistry; sessions: FileSessionStore; chatDefaults: ChatDefaultsStore; access: AccessControl;
    memory?: MemoryCommands;
    config: Pick<AppConfig, 'defaultAgent' | 'agentCwd' | 'handoffTimeoutMs' | 'ownerOpenId'>;
  }) {
    this.runner = deps.runner;
    this.registry = deps.registry;
    this.sessions = deps.sessions;
    this.chatDefaults = deps.chatDefaults;
    this.access = deps.access;
    this.memory = deps.memory ?? null;
    this.config = deps.config;
  }

  /** The ids that are commands in their own right: "/<agent> question". */
  agentIds(): string[] {
    return this.registry.statuses().map((s) => s.id);
  }

  /**
   * `reply` is what to tell the chat; empty when there is nothing to say. `continueWith` is set when the
   * command was a switch that carried a message and the switch is in effect: the message for the agent.
   */
  async handle(cmd: Command, ctx: CommandContext): Promise<{ reply: string; continueWith?: string }> {
    const key = buildSessionKey(ctx.chatId, ctx.threadId);
    const busy = this.runner.isRunning(key);
    switch (cmd.kind) {
      case 'help': return { reply: HELP };
      case 'invalid': return { reply: cmd.message };
      case 'stop': return { reply: this.runner.abort(key) ? '已终止正在运行的任务。' : '当前没有在运行的任务。' };
      case 'agent-show': return { reply: await this.showAgents(ctx, key) };
      case 'model-show': return { reply: await this.showModel(ctx, key) };
      case 'access': return { reply: await this.handleAccess(cmd.args, ctx) };
      case 'flush': return { reply: await this.flushNow(ctx) };
      case 'memory-show': return { reply: await this.showMemory(ctx) };
      case 'forget': return { reply: await this.forget(cmd.hash, cmd.tier, cmd.promoteToRule, ctx) };
      case 'agent-switch': {
        // Checked before anything is switched: a line that cannot be carried out in full changes nothing.
        if (cmd.model !== undefined && !isSafeModelName(cmd.model)) return { reply: UNSAFE_MODEL_NAME };
        // Nothing to change: the line is just a message for the agent already in use. It needs no free
        // session and no note; like any other message it may wait behind a turn that is running.
        if (cmd.message !== undefined && !cmd.fresh && await this.alreadyOn(cmd.agentId, cmd.model, ctx, key)) {
          return { reply: '', continueWith: cmd.message };
        }
        if (busy) return { reply: BUSY };
        // Held as a turn of this session: a message that arrives while the old agent writes its summary
        // waits, and is then answered by the new agent.
        return this.runner.withSessionLock(key, () => this.switchAndAsk(cmd, ctx, key));
      }
      case 'model-set': return { reply: busy ? BUSY : await this.setModel(cmd.name, ctx, key) };
      case 'model-reset': return { reply: busy ? BUSY : await this.setModel(null, ctx, key) };
      case 'compact': {
        if (busy) return { reply: BUSY };
        // Held as a turn of this session, like a switch: a message that arrives meanwhile waits for the new session.
        return { reply: await this.runner.withSessionLock(key, () => this.compact(ctx, key)) };
      }
      // Carried out where messages are: it is a question to an agent, not a change to the conversation.
      case 'ask': return { reply: ASK_USAGE };
      case 'new': {
        if (busy) return { reply: BUSY };
        // Held as a turn of this session: a message that arrives while the old conversation is being
        // archived waits, and then runs in the new one.
        return { reply: await this.runner.withSessionLock(key, () => this.startNewConversation(ctx, key)) };
      }
    }
  }

  private async target(ctx: CommandContext, key: string) {
    const record = (await this.sessions.get(key)) ?? emptySession(ctx.chatId, ctx.threadId);
    return { record, target: resolveTarget(record, this.chatDefaults.get(ctx.chatId), this.config, this.registry) };
  }

  private update(ctx: CommandContext, key: string, fn: (r: SessionRecord) => SessionRecord): Promise<SessionRecord> {
    return this.sessions.update(key, ctx.chatId, ctx.threadId, fn);
  }

  private name(agentId: string): string {
    return this.registry.get(agentId)?.displayName ?? agentId;
  }

  private describe(status: AgentStatus): string {
    if (!status.available) return `- ${status.id}（${status.displayName}）：不可用，${status.reason ?? '原因未知'}`;
    const enforcement = status.sandboxEnforcement === 'os' ? '系统级沙箱' : '写入范围不是硬约束';
    const isolation = status.isolated ? '不加载全局配置' : '继承全局配置';
    const reads = status.readDeny === 'enforced' ? '读不到 connector 自己的文件' : '读得到 connector 自己的文件';
    return `- ${status.id}（${status.displayName}）：可用 · 档位 ${status.sandbox} · ${enforcement} · ${isolation} · ${reads}`;
  }

  private availableIds(): string {
    const ids = this.registry.statuses().filter((s) => s.available).map((s) => s.id);
    return ids.length ? ids.join('、') : '（无）';
  }

  private async showAgents(ctx: CommandContext, key: string): Promise<string> {
    const { target } = await this.target(ctx, key);
    return [
      `当前 agent：${this.name(target.agentId)}（${target.agentId}）`,
      `模型：${target.model ?? '默认'}`,
      '',
      '全部 agent：',
      ...this.registry.statuses().map((s) => this.describe(s)),
      '',
      '切换：/handoff <agent>（带着上下文交接）或 /switch <agent>（不继承上下文）',
      '后面可以直接跟要问的内容；/<agent> 是 /handoff <agent> 的简写；<agent>:<模型> 同时指定模型',
    ].join('\n');
  }

  private async alreadyOn(agentId: string, model: string | undefined, ctx: CommandContext, key: string): Promise<boolean> {
    const { target } = await this.target(ctx, key);
    return target.agentId === agentId && (model === undefined || target.modelName === model);
  }

  /** The switch, then the model that was named with the agent, then what to tell the chat. */
  private async switchAndAsk(
    cmd: Extract<Command, { kind: 'agent-switch' }>, ctx: CommandContext, key: string,
  ): Promise<{ reply: string; continueWith?: string }> {
    // A conversation with nothing in it yet: no agent session, no summary waiting, nothing said. Naming the
    // agent in its first message switches from nothing, so there is nothing to announce; the answer shows who gave it.
    const before = (await this.target(ctx, key)).record;
    const blank = cmd.message !== undefined && !before.sessionId && !before.pendingHandoff && !this.memory?.hasBuffered(ctx.chatId, ctx.threadId);
    const result = await this.switchAgent(cmd.agentId, cmd.fresh, ctx, key, cmd.message !== undefined);
    if (result.state === 'refused') return { reply: result.reply };
    // The model named with the agent becomes this conversation's model for that agent, as /model would set it.
    let modelNote = '';
    if (cmd.model !== undefined && (await this.target(ctx, key)).target.modelName !== cmd.model) modelNote = await this.setModel(cmd.model, ctx, key);
    const changed = [result.state === 'switched' ? result.reply : '', modelNote].filter(Boolean).join('\n');
    if (cmd.message === undefined) return { reply: changed || result.reply };
    return { reply: blank ? '' : changed, continueWith: cmd.message };
  }

  /** Where the conversation starts over when nothing of the earlier one is to be carried along. */
  private freshBoundary(r: SessionRecord, ctx: CommandContext, carriesMessage: boolean): NonNullable<SessionRecord['boundary']> {
    const at = ctx.timestampMs ?? Date.now();
    // When the same line carries the message to ask, that message is the first of the new stretch:
    // the cut lies just before it, and it is not named as the cut-off message.
    if (carriesMessage) return { generation: (r.boundary?.generation ?? 0) + 1, cutoffTimestampMs: at - 1 };
    return { generation: (r.boundary?.generation ?? 0) + 1, ...(ctx.messageId ? { cutoffMessageId: ctx.messageId } : {}), cutoffTimestampMs: at };
  }

  /** `carriesMessage`: the same line also holds what to ask the new agent, which is run right after. */
  private async switchAgent(
    agentId: string, fresh: boolean, ctx: CommandContext, key: string, carriesMessage: boolean,
  ): Promise<{ reply: string; state: 'switched' | 'unchanged' | 'refused' }> {
    const refused = (reply: string) => ({ reply, state: 'refused' as const });
    const switched = (reply: string) => ({ reply, state: 'switched' as const });
    const status = this.registry.status(agentId);
    if (!status) return refused(`没有名为 ${agentId} 的 agent。可用：${this.availableIds()}`);
    if (!status.available) return refused(`${agentId} 当前不可用：${status.reason ?? '原因未知'}。可用：${this.availableIds()}`);

    const { record, target } = await this.target(ctx, key);
    if (target.agentId === agentId) {
      if (!fresh) return { reply: `当前已经是 ${this.name(agentId)}，没有变化。`, state: 'unchanged' };
      // "Without the earlier context" asked of the agent already in use: the same agent, a new session.
      await this.update(ctx, key, (r) => ({ ...clearHandoff(withNewSession(r)), boundary: this.freshBoundary(r, ctx, carriesMessage) }));
      if (this.memory) {
        void this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'agent_switch' }).catch(() => undefined);
        this.memory.resetInjection(ctx.chatId, ctx.threadId);
      }
      return switched(`${this.name(agentId)} 已开新会话，不继承之前的上下文。`);
    }

    const previous = target.agentId;
    const resumeId = resumableSessionId(record, previous, target.cwd);
    const handoffWanted = !fresh;
    // In a group the old agent session may have been given one member's private profile lines. Its own
    // summary must not become shared memory or reach the next speaker, so there the handoff is written
    // from what was actually said in the chat.
    const shared = ctx.chatType !== 'p2p' || Boolean(record.memoryVisibility);
    const wantHandoff = handoffWanted && resumeId !== null && !shared;

    let summary: string | null = null;
    let handoffFailed = false;
    if (wantHandoff) {
      const tiers = this.registry.get(previous)?.capabilities.sandboxLevels ?? [];
      await ctx.notify?.(`正在让 ${this.name(previous)} 总结交接，最长约 ${Math.round(this.config.handoffTimeoutMs / 60000) || 1} 分钟。期间可以用 /stop 取消切换。`).catch(() => undefined);
      const outcome = await this.runner.runOnce({
        sessionKey: key, // the summary run makes the session busy: /stop can cancel it, other commands wait
        agentId: previous, model: target.modelName, prompt: HANDOFF_PROMPT, cwd: target.cwd, resumeSessionId: resumeId,
        sandbox: tiers.includes('read-only') ? 'read-only' : this.registry.effectiveSandbox(previous),
        timeoutMs: this.config.handoffTimeoutMs,
      });
      if (outcome.failure === 'aborted') return refused(`已取消切换，仍然使用 ${this.name(previous)}。${carriesMessage ? '这条消息没有执行。' : ''}`);
      if (outcome.ok) summary = outcome.text.slice(0, HANDOFF_MAX_CHARS);
      else handoffFailed = true;
    }

    let fromChat = false;
    if (handoffWanted && shared && this.memory?.hasBuffered(ctx.chatId, ctx.threadId)) {
      await ctx.notify?.('正在整理这段对话的摘要，交给新的 agent，稍等。').catch(() => undefined);
      // This summary is what the next agent starts from, so it is written like any other handoff: on the default model.
      const archived = await this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'agent_switch', forHandoff: true });
      fromChat = true;
      if (archived.status === 'flushed' && archived.summary) summary = archived.summary.slice(0, HANDOFF_MAX_CHARS);
      else handoffFailed = archived.status === 'failed';
    }

    // Without a handoff the cut is as clean as /new makes it: nothing said before it, to any agent of the
    // conversation or by one, reaches an agent after it.
    if (!handoffWanted) await this.forgetSideState(ctx, key);

    // A summary that was written for an agent which then never got to use it (its first turn failed, say)
    // is still the best account of the conversation: it travels on when no newer one could be written.
    let keptEarlier = false;
    await this.update(ctx, key, (r) => {
      const earlier = handoffWanted && !summary ? r.pendingHandoff : undefined;
      keptEarlier = Boolean(earlier);
      const next = {
        ...clearHandoff(withNewSession(r)), agent: agentId,
        // Without a handoff nothing of the earlier conversation is to reach the new agent, the recent turns included.
        ...(handoffWanted ? {} : { boundary: this.freshBoundary(r, ctx, carriesMessage) }),
      };
      if (summary) return { ...next, pendingHandoff: { from: fromChat ? '之前的对话' : this.name(previous), summary, createdAt: Date.now() } };
      return earlier ? { ...next, pendingHandoff: earlier } : next;
    });

    if (this.memory) {
      if (summary && !fromChat) {
        // The outgoing agent's summary doubles as the stored summary of this stretch: no second run.
        // It covers this conversation only, so topic threads of the same chat keep their own turns.
        await this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'agent_switch', summaryOverride: summary, ...(ctx.threadId ? {} : { mainOnly: true }) });
      } else if (!fromChat) {
        // Nothing to hand over: archive in the background so the switch is not held up.
        void this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'agent_switch' }).catch(() => undefined);
      }
      this.memory.resetInjection(ctx.chatId, ctx.threadId);
    }

    const to = this.name(agentId);
    const carried = carriesMessage ? `这条消息会带着它交给 ${to}。` : `下一条消息会带给 ${to}。`;
    if (summary && fromChat) return switched(`已切换到 ${to}。之前对话的摘要已整理好，${carried}`);
    if (summary) return switched(`已切换到 ${to}。${this.name(previous)} 已写好交接摘要，${carried}`);
    if (keptEarlier) return switched(`已切换到 ${to}。之前写好的那份交接摘要还没用上，${carried}`);
    if (handoffFailed) return switched(`已切换到 ${to}。交接失败（没能得到摘要），新会话不继承之前的上下文。`);
    return switched(`已切换到 ${to}。新会话不继承之前的上下文。`);
  }

  /**
   * /compact: the conversation goes on with the same agent and model in a new session that starts from a
   * summary of the old one. Without a summary nothing is changed: a conversation is never emptied by it.
   */
  private async compact(ctx: CommandContext, key: string): Promise<string> {
    const { record, target } = await this.target(ctx, key);
    const agentId = target.agentId;
    const resumeId = resumableSessionId(record, agentId, target.cwd);
    // As for a handoff: in a group the agent session may hold one member's private profile lines, so
    // its own summary must not reach the next speaker. There the summary is written from the chat itself.
    const shared = ctx.chatType !== 'p2p' || Boolean(record.memoryVisibility);

    let summary: string | null = null;
    let fromChat = false;
    let coveredMessages = 0;
    if (!shared) {
      if (resumeId === null) return '当前没有可以压缩的会话。';
      const tiers = this.registry.get(agentId)?.capabilities.sandboxLevels ?? [];
      await ctx.notify?.(`正在让 ${this.name(agentId)} 总结这段对话，最长约 ${Math.round(this.config.handoffTimeoutMs / 60000) || 1} 分钟。期间可以用 /stop 取消。`).catch(() => undefined);
      const outcome = await this.runner.runOnce({
        sessionKey: key, // makes the session busy: /stop can cancel it, other commands wait
        agentId, model: target.modelName, prompt: COMPACT_PROMPT, cwd: target.cwd, resumeSessionId: resumeId,
        sandbox: tiers.includes('read-only') ? 'read-only' : this.registry.effectiveSandbox(agentId),
        timeoutMs: this.config.handoffTimeoutMs,
      });
      if (outcome.failure === 'aborted') return '已取消压缩，会话保持不变。';
      if (!outcome.ok) return `压缩失败（没能得到摘要：${(outcome.errorSummary ?? outcome.failure ?? '原因未知').replace(/\s+/g, ' ').slice(0, 200)}），会话保持不变。`;
      summary = outcome.text.slice(0, HANDOFF_MAX_CHARS);
    } else {
      if (!this.memory) return '没有压缩：群聊里的摘要要从记忆里的对话记录来写，而记忆功能未开启。会话保持不变；要丢掉上下文重新开始，用 /new。';
      if (resumeId === null) return '当前没有可以压缩的会话。';
      // Under a task report the session holds what the run itself looked up; the chat only has the replies.
      if (record.job) return '没有压缩：群里任务报告下的追问，摘要只能从聊天记录来写，会丢掉那次运行本身查到的内容。会话保持不变。';
      const nothingRecorded = '没有压缩：记忆里还没有这段对话的记录，写不出摘要。会话保持不变。';
      if (!this.memory.hasBuffered(ctx.chatId, ctx.threadId)) return nothingRecorded;
      await ctx.notify?.(`正在根据聊天记录整理这段对话的摘要，最长约 ${Math.round(this.config.handoffTimeoutMs / 60000) || 1} 分钟。期间可以用 /stop 取消。`).catch(() => undefined);
      // What the new session starts from, so it is written like a handoff: on the default model. Only this
      // conversation's turns: a topic thread of the same chat is another conversation and keeps its own.
      const archived = await this.memory.flush(ctx.chatId, {
        threadId: ctx.threadId, reason: 'new_session', forHandoff: true, ...(ctx.threadId ? {} : { mainOnly: true }),
        sessionKey: key, timeoutMs: this.config.handoffTimeoutMs,
      });
      if (archived.aborted) return '已取消压缩，会话保持不变。';
      if (archived.status === 'empty') return nothingRecorded;
      if (archived.status !== 'flushed' || !archived.summary) {
        const why = archived.status === 'failed' ? (archived.reason ?? '原因未知').replace(/\s+/g, ' ').slice(0, 200) : '没能得到摘要';
        return `压缩失败（${why}），会话保持不变。`;
      }
      summary = archived.summary.slice(0, HANDOFF_MAX_CHARS);
      fromChat = true;
      coveredMessages = archived.messageCount ?? 0;
    }

    const from = fromChat ? '之前的对话' : this.name(agentId);
    await this.update(ctx, key, (r) => ({ ...clearHandoff(withNewSession(r)), pendingHandoff: { from, summary, createdAt: Date.now(), compacted: true } }));
    if (this.memory) {
      // The agent's own summary doubles as the stored summary of this stretch: no second run.
      if (!fromChat) await this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'new_session', summaryOverride: summary, ...(ctx.threadId ? {} : { mainOnly: true }) });
      this.memory.resetInjection(ctx.chatId, ctx.threadId);
    }
    // Said as it is: this summary covers what the memory still had of the chat, not the agent's whole session.
    return fromChat
      ? `已压缩：摘要是根据聊天记录里最近的 ${coveredMessages} 条消息整理的（更早已归档的内容不在摘要里，仍在记忆中）。下一条消息起换成从摘要开始的新会话，agent 和模型不变。`
      : `已压缩：${this.name(agentId)} 写好了这段对话的摘要，下一条消息起换成从摘要开始的新会话，agent 和模型不变。`;
  }

  /** /new: archive what was said, then start over; the summary travels to the new session. */
  private async startNewConversation(ctx: CommandContext, key: string): Promise<string> {
    let summary: string | undefined;
    let note = '';
    // The line between the two conversations is drawn before the archive starts. A message that arrives
    // while it runs has its context read at once, and must not be handed what was said before /new.
    await this.update(ctx, key, (r) => ({
      ...r,
      boundary: {
        generation: (r.boundary?.generation ?? 0) + 1,
        ...(ctx.messageId ? { cutoffMessageId: ctx.messageId } : {}),
        cutoffTimestampMs: ctx.timestampMs ?? Date.now(),
      },
    }));
    if (this.memory?.hasBuffered(ctx.chatId, ctx.threadId)) {
      await ctx.notify?.('正在归档上一段对话，稍等。不想等可以发 /stop：新会话照常开始，只是不带摘要。').catch(() => undefined);
      // The summary run is a turn of this session: /stop reaches it. Stopping it does not undo /new — the
      // conversation starts over without the summary, and what was said stays to be archived later.
      const outcome = await this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'new_session', sessionKey: key });
      summary = outcome.status === 'flushed' ? outcome.summary : undefined;
      if (!summary) {
        note = outcome.aborted ? '归档已取消，没有带上之前的摘要；对话内容已保留，稍后会再归档。'
          : outcome.status === 'failed' ? `归档失败（${(outcome.reason ?? '原因未知').replace(/\s+/g, ' ').slice(0, 300)}），没有带上之前的摘要；对话内容已保留，稍后会再试归档。` : '没有带上之前的摘要。';
      }
    }
    await this.forgetSideState(ctx, key);
    await this.update(ctx, key, (r) => {
      const next = clearHandoff(withNewSession(r));
      return {
        ...next,
        ...(summary ? { pendingHandoff: { from: '上一段对话', summary: summary.slice(0, HANDOFF_MAX_CHARS), createdAt: Date.now() } } : {}),
      };
    });
    this.memory?.resetInjection(ctx.chatId, ctx.threadId);
    if (summary) return '已开始新会话，并带上了上一段对话的摘要。';
    return note ? `已开始新会话。${note}` : '已开始新会话，之前的上下文不再带入。';
  }

  /**
   * Every agent of the conversation starts over, not only the one it is with: the sessions of agents
   * that were asked on the side go, and so does what they answered and what was last said.
   */
  private async forgetSideState(ctx: CommandContext, key: string): Promise<void> {
    await Promise.all(this.registry.ids().map((agentId) => this.sessions.delete(buildSideSessionKey(ctx.chatId, ctx.threadId, agentId))));
    this.runner.forgetExchanges(key);
  }

  private async flushNow(ctx: CommandContext): Promise<string> {
    if (!this.memory) return MEMORY_OFF;
    const outcome = await this.memory.flush(ctx.chatId, { threadId: ctx.threadId, reason: 'manual' });
    switch (outcome.status) {
      case 'empty': return '没有需要归档的内容。';
      case 'busy': return '这个会话正在归档，请稍后再试。';
      case 'failed': return `归档失败：${(outcome.reason ?? '原因未知').replace(/\s+/g, ' ').slice(0, 300)}。对话内容已保留，稍后会再试。`;
      default:
        return outcome.summary
          ? `已归档 ${outcome.messageCount ?? 0} 条消息。\n\n摘要：${outcome.summary}`
          : `已处理 ${outcome.messageCount ?? 0} 条消息，但摘要看起来全是凭据类内容，没有保存。`;
    }
  }

  private async showMemory(ctx: CommandContext): Promise<string> {
    if (!this.memory) return MEMORY_OFF;
    const isPrivateChat = ctx.chatType === 'p2p';
    const lines = await this.memory.listOwnMemory(ctx.senderId, isPrivateChat);
    const render = (tier: 'public' | 'private'): string[] => lines.filter((l) => l.tier === tier).map((l) => `- [${l.hash}] ${l.text}`);
    const pub = render('public');
    const priv = render('private');
    const out: string[] = [];
    if (pub.length === 0 && priv.length === 0) out.push('还没有记住关于你的内容。');
    if (pub.length) out.push('公开（群里也可能用到）：', ...pub);
    if (priv.length) out.push('', '私密（只在和你的单聊里使用）：', ...priv);
    if (!isPrivateChat) out.push('', '私密的部分不在群里显示，请到和我的单聊里发 /memory 查看。');
    if (pub.length || priv.length) out.push('', '删除某一条：/forget <编号>（私密层的加 --private）');
    // Only when something is in the way: turns that wait for the conversation to go quiet are the normal state.
    const archive = this.memory.archiveState?.(ctx.chatId);
    if (archive && archive.pending > 0 && (archive.waitingFor || archive.lastFailure)) {
      const now = Date.now();
      const inMinutes = (ms: number): number => Math.max(1, Math.round(ms / 60_000));
      if (archive.waitingFor) {
        out.push('', `这个会话有 ${archive.pending} 条消息等待归档：电脑刚唤醒或没有联网，联网后会自动归档。`);
      } else if (archive.lastFailure) {
        const next = archive.nextAttemptAt !== undefined && archive.nextAttemptAt > now ? `约 ${inMinutes(archive.nextAttemptAt - now)} 分钟后自动重试，` : '';
        out.push('', `这个会话有 ${archive.pending} 条消息等待归档。上次自动归档失败（${inMinutes(now - archive.lastFailure.at)} 分钟前）：${archive.lastFailure.reason.slice(0, 200)}。${next}也可以发 /flush 立即归档。`);
      }
    }
    return out.join('\n');
  }

  private async forget(hash: string, tier: 'public' | 'private', promoteToRule: boolean, ctx: CommandContext): Promise<string> {
    if (!this.memory) return MEMORY_OFF;
    const result = await this.memory.forget(ctx.senderId, tier, hash, promoteToRule);
    if (!result.removed) return `没有找到编号为 ${hash} 的${tier === 'private' ? '私密' : '公开'}记忆。用 /memory 查看编号${tier === 'public' ? '；私密层的要加 --private' : ''}。`;
    if (result.ruleAdded) return '已删除这条记忆，并已加入隐私规则：以后类似的内容会被当作私密。';
    if (promoteToRule) return `已删除这条记忆，但没能加入隐私规则（${result.warning ?? '原因未知'}）。`;
    return '已删除这条记忆。';
  }

  private async showModel(ctx: CommandContext, key: string): Promise<string> {
    const { target } = await this.target(ctx, key);
    const adapter = this.registry.get(target.agentId);
    const aliases = { ...adapter?.defaultModelAliases, ...this.registry.settings(target.agentId).modelAliases };
    const lines = [
      `当前 agent：${this.name(target.agentId)}`,
      `当前模型：${target.model ?? '默认（由该 agent 自己决定）'}${target.modelName && target.modelName !== target.model ? `（别名 ${target.modelName}）` : ''}`,
    ];
    const aliasEntries = Object.entries(aliases);
    if (aliasEntries.length) lines.push('', '别名：', ...aliasEntries.map(([alias, id]) => `- ${alias} → ${id}`));
    if (adapter?.listModels) {
      try {
        const models = await adapter.listModels(this.registry.settings(target.agentId).command);
        if (models.length) lines.push('', '可选模型：', ...models.slice(0, 40).map((m) => `- ${m.id}${m.label ? `（${m.label}）` : ''}`));
      } catch {
        // listing models is a convenience; the command still answers without it
      }
    }
    lines.push('', '设定：/model <名字>；恢复默认：/model reset');
    return lines.join('\n');
  }

  private async setModel(name: string | null, ctx: CommandContext, key: string): Promise<string> {
    if (name !== null && !isSafeModelName(name)) return UNSAFE_MODEL_NAME;
    const { target } = await this.target(ctx, key);
    await this.update(ctx, key, (r) => {
      const models = { ...r.models };
      if (name === null) delete models[target.agentId];
      else models[target.agentId] = name;
      return { ...r, models };
    });
    const agent = this.name(target.agentId);
    if (name === null) return `${agent} 已恢复默认模型。`;
    const resolved = this.registry.resolveModel(target.agentId, name);
    return `${agent} 的模型已设为 ${resolved}${resolved !== name ? `（别名 ${name}）` : ''}。`;
  }

  private async handleAccess(args: string[], ctx: CommandContext): Promise<string> {
    // The sender's own id is what the setting needs, and nothing else tells them what it is.
    if (!this.config.ownerOpenId) {
      const own = ctx.senderId.startsWith('ou_') ? `你的 open_id 是 ${ctx.senderId}。` : '';
      return `还没有配置 owner。请先在配置里设置 LARK_OWNER_OPEN_ID，/access 才能使用。${own}`;
    }
    if (ctx.senderId !== this.config.ownerOpenId) return '只有 owner 可以使用 /access。';

    if (args.length === 0 || (args.length === 1 && args[0] === 'list')) return this.renderAccess(this.access.snapshot());

    const [action, kind, given, ...extra] = args;
    const spec = ACCESS_LISTS[kind ?? ''];
    if ((action !== 'add' && action !== 'remove') || !spec || !given || extra.length) return ACCESS_USAGE;
    let value = given;
    // `current` is the group the command was sent in: its id is not something a user can look up in Feishu.
    if (given.toLowerCase() === ACCESS_CURRENT) {
      if (spec.prefix !== 'oc_') return `「${spec.label}」不能用 ${ACCESS_CURRENT}，请写出 ${spec.prefix} 开头的 id。`;
      // A private chat is let in through the user list; its id in a list of groups would let in nobody.
      if (ctx.chatType !== 'group' || !ctx.chatId.startsWith('oc_')) return `${ACCESS_CURRENT} 指发这条指令的群，只能在群里使用：到那个群里 @ 机器人发这条指令，或者在这里写出群的 id（oc_…）。`;
      value = ctx.chatId;
    }
    if (!value.startsWith(spec.prefix) || !/^[A-Za-z0-9_-]{4,128}$/.test(value)) return `${spec.label}的 id 应以 ${spec.prefix} 开头。${ACCESS_USAGE}`;

    const { changed, snapshot } = await this.access.mutate({ action, list: spec.list, value, updatedBy: ctx.senderId });
    const verb = action === 'add' ? '加入' : '移出';
    return `${changed ? `已把 ${value} ${verb}「${spec.label}」。` : `「${spec.label}」没有变化（${value}）。`}\n\n${this.renderAccess(snapshot)}`;
  }

  private renderAccess(snapshot: Record<AccessListName, string[]>): string {
    const section = (label: string, ids: string[]): string => `${label}：${ids.length ? ids.join('、') : '（空）'}`;
    const open = snapshot.allowed_user_ids.length === 0 && snapshot.allowed_chat_ids.length === 0;
    return [
      section('允许的用户', snapshot.allowed_user_ids),
      section('允许的群', snapshot.allowed_chat_ids),
      section('免 @ 的群', snapshot.group_no_mention_chat_ids),
      ...(open ? ['', '注意：两张允许名单都为空，任何能找到机器人的人都可以对话。'] : []),
    ].join('\n');
  }
}

function clearHandoff(record: SessionRecord): SessionRecord {
  const { pendingHandoff: _dropped, ...rest } = record;
  return rest;
}
