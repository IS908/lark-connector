import type { AppConfig } from '../config.js';
import type { Command } from '../domain/commands.js';
import { isSafeModelName, MAX_MODEL_NAME_LENGTH } from '../domain/model-name.js';
import { buildSessionKey, emptySession, resumableSessionId, withNewSession, type SessionRecord } from '../domain/session.js';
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
  /** Sends an interim note to the chat when a command will take a while. */
  notify?: (text: string) => Promise<void>;
}

/** Fixed instruction given to the outgoing agent when a conversation is handed to another agent. */
export const HANDOFF_PROMPT = [
  'This conversation is about to be continued by a different assistant that has not seen any of it.',
  'Write a handoff summary for that assistant, in the language the user has been using.',
  'Cover: what the user wants, what has been done so far, decisions and constraints that still apply, files or resources involved, and what is still open.',
  'Keep it under 1500 characters. Output only the summary itself, with no preamble and no tool use.',
].join('\n');

const HANDOFF_MAX_CHARS = 4000;
const BUSY = '当前有任务在运行，请先 /stop，再执行这条指令。';
const ACCESS_LISTS: Record<string, { list: AccessListName; label: string; prefix: string }> = {
  user: { list: 'allowed_user_ids', label: '允许的用户', prefix: 'ou_' },
  chat: { list: 'allowed_chat_ids', label: '允许的群', prefix: 'oc_' },
  'no-mention': { list: 'group_no_mention_chat_ids', label: '免 @ 的群', prefix: 'oc_' },
};
const ACCESS_USAGE = '用法：/access 查看名单；/access add|remove user <ou_…>；/access add|remove chat <oc_…>；/access add|remove no-mention <oc_…>。';

const HELP = [
  '可用指令：',
  '/agent — 查看当前 agent 和可用 agent',
  '/agent <id> — 切换 agent，先由当前 agent 总结交接',
  '/agent <id> --fresh — 切换 agent，不继承上下文',
  '/model — 查看当前模型和别名',
  '/model <名字> — 设定当前 agent 的模型；/model reset 恢复默认',
  '/new — 当前 agent 开新会话',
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
  private readonly config: Pick<AppConfig, 'defaultAgent' | 'agentCwd' | 'agentSwitchMode' | 'handoffTimeoutMs' | 'ownerOpenId'>;

  constructor(deps: {
    runner: AgentTurnRunner; registry: AgentRegistry; sessions: FileSessionStore; chatDefaults: ChatDefaultsStore; access: AccessControl;
    config: Pick<AppConfig, 'defaultAgent' | 'agentCwd' | 'agentSwitchMode' | 'handoffTimeoutMs' | 'ownerOpenId'>;
  }) {
    this.runner = deps.runner;
    this.registry = deps.registry;
    this.sessions = deps.sessions;
    this.chatDefaults = deps.chatDefaults;
    this.access = deps.access;
    this.config = deps.config;
  }

  async handle(cmd: Command, ctx: CommandContext): Promise<{ reply: string }> {
    const key = buildSessionKey(ctx.chatId, ctx.threadId);
    const busy = this.runner.isRunning(key);
    switch (cmd.kind) {
      case 'help': return { reply: HELP };
      case 'invalid': return { reply: cmd.message };
      case 'stop': return { reply: this.runner.abort(key) ? '已终止正在运行的任务。' : '当前没有在运行的任务。' };
      case 'agent-show': return { reply: await this.showAgents(ctx, key) };
      case 'model-show': return { reply: await this.showModel(ctx, key) };
      case 'access': return { reply: await this.handleAccess(cmd.args, ctx) };
      case 'agent-switch': return { reply: busy ? BUSY : await this.switchAgent(cmd.agentId, cmd.fresh, ctx, key) };
      case 'model-set': return { reply: busy ? BUSY : await this.setModel(cmd.name, ctx, key) };
      case 'model-reset': return { reply: busy ? BUSY : await this.setModel(null, ctx, key) };
      case 'new': {
        if (busy) return { reply: BUSY };
        await this.update(ctx, key, (r) => clearHandoff(withNewSession(r)));
        return { reply: '已开始新会话，之前的上下文不再带入。' };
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
    return `- ${status.id}（${status.displayName}）：可用 · 档位 ${status.sandbox} · ${enforcement} · ${isolation}`;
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
      '切换：/agent <id>（交接）或 /agent <id> --fresh（不继承上下文）',
    ].join('\n');
  }

  private async switchAgent(agentId: string, fresh: boolean, ctx: CommandContext, key: string): Promise<string> {
    const status = this.registry.status(agentId);
    if (!status) return `没有名为 ${agentId} 的 agent。可用：${this.availableIds()}`;
    if (!status.available) return `${agentId} 当前不可用：${status.reason ?? '原因未知'}。可用：${this.availableIds()}`;

    const { record, target } = await this.target(ctx, key);
    if (target.agentId === agentId) return `当前已经是 ${this.name(agentId)}，没有变化。`;

    const previous = target.agentId;
    const resumeId = resumableSessionId(record, previous, target.cwd);
    const wantHandoff = !fresh && this.config.agentSwitchMode === 'handoff' && resumeId !== null;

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
      if (outcome.failure === 'aborted') return `已取消切换，仍然使用 ${this.name(previous)}。`;
      if (outcome.ok) summary = outcome.text.slice(0, HANDOFF_MAX_CHARS);
      else handoffFailed = true;
    }

    await this.update(ctx, key, (r) => {
      const next = { ...clearHandoff(withNewSession(r)), agent: agentId };
      return summary ? { ...next, pendingHandoff: { from: this.name(previous), summary, createdAt: Date.now() } } : next;
    });

    const to = this.name(agentId);
    if (summary) return `已切换到 ${to}。${this.name(previous)} 已写好交接摘要，下一条消息会带给 ${to}。`;
    if (handoffFailed) return `已切换到 ${to}。交接失败（${this.name(previous)} 没能给出摘要），新会话不继承之前的上下文。`;
    return `已切换到 ${to}。新会话不继承之前的上下文。`;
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
    if (name !== null && !isSafeModelName(name)) {
      return `这个模型名不能用：模型名不能以 - 开头，不能包含控制字符，长度不超过 ${MAX_MODEL_NAME_LENGTH} 个字符。`;
    }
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
    if (!this.config.ownerOpenId) return '还没有配置 owner。请先在配置里设置 LARK_OWNER_OPEN_ID，/access 才能使用。';
    if (ctx.senderId !== this.config.ownerOpenId) return '只有 owner 可以使用 /access。';

    if (args.length === 0 || (args.length === 1 && args[0] === 'list')) return this.renderAccess(this.access.snapshot());

    const [action, kind, value, ...extra] = args;
    const spec = ACCESS_LISTS[kind ?? ''];
    if ((action !== 'add' && action !== 'remove') || !spec || !value || extra.length) return ACCESS_USAGE;
    if (!value.startsWith(spec.prefix) || !/^[A-Za-z0-9_-]{4,128}$/.test(value)) return `${spec.label}的 id 应以 ${spec.prefix} 开头。${ACCESS_USAGE}`;

    const { changed, snapshot } = await this.access.mutate({ action, list: spec.list, value, updatedBy: ctx.senderId });
    const verb = action === 'add' ? '加入' : '移出';
    return `${changed ? `已把 ${value} ${verb}「${spec.label}」。` : `「${spec.label}」没有变化。`}\n\n${this.renderAccess(snapshot)}`;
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
