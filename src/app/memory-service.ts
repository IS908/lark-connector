import fs from 'node:fs/promises';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { buildSessionKey, sessionThreadId } from '../domain/session.js';
import type { AgentRegistry } from '../infra/agents/registry.js';
import type { LarkMessage } from '../infra/lark/lark-message.js';
import type { BoundaryReader } from '../infra/memory/boundary.js';
import type { ArchiveState, ConversationBuffer, ConversationFlushReason } from '../infra/memory/buffer.js';
import { buildFlushPrompt, buildProfileDistillationPrompt, parseTieredProfile } from '../infra/memory/distiller.js';
import { MemoryCredentialMaterialError, type MemoryStore } from '../infra/memory/file.js';
import { createMemoryDedupScopeKey, MemoryContextDeduper } from '../infra/memory/memory-context-dedup.js';
import { collectMemoryEnrichment } from '../infra/memory/memory-enricher.js';
import { addL2Rule, filterCredentialMaterial, loadL2Rules } from '../infra/memory/privacy-rules.js';
import { profileSessionBinding } from '../infra/memory/profile-context-policy.js';
import type { FileSessionStore } from '../infra/store/session-store.js';
import type { AgentTurnRunner, TurnOutcome } from './agent-turn-runner.js';

export interface FlushOutcome {
  status: 'flushed' | 'empty' | 'busy' | 'failed';
  /** The stored summary. Absent when nothing was stored. */
  summary?: string;
  messageCount?: number;
  /** Why a flush failed. */
  reason?: string;
  /** The flush failed because its summary run was stopped. */
  aborted?: boolean;
}

/** A summary run that did not produce a summary; `aborted` when it was stopped on purpose. */
class SummaryRunError extends Error {
  constructor(message: string, readonly aborted: boolean) { super(message); }
}

type MemoryConfig = Pick<AppConfig, 'memoryEnabled' | 'memoryAgent' | 'memoryTimeoutMs' | 'agentTimeoutMs' | 'agentCwd' | 'memoryDedupWindowMs' | 'privacyRulesPath' | 'memoriesDir'
  | 'profileDistillationEnabled' | 'profileDistillationMinEpisodes' | 'profileDistillationMaxEpisodes' | 'profileDistillationCooldownMs'>;

export interface DistillationResult {
  status: 'disabled' | 'skipped' | 'done' | 'error';
  reason?: string;
}

export interface MemoryLine {
  tier: 'public' | 'private';
  /** Eight-character id of the line, used with /forget. */
  hash: string;
  text: string;
}

/** How much of one answer is kept for the summary: its beginning and, when it is longer, its end. */
const BOT_REPLY_MAX_CHARS = 2000;
const BOT_REPLY_TAIL_CHARS = 500;
const BOT_REPLY_CUT = '\n…\n';

/** An answer usually opens with what it is about and closes with what it came to; the middle is what goes. */
function clipBotReply(text: string): string {
  if (text.length <= BOT_REPLY_MAX_CHARS) return text;
  const head = BOT_REPLY_MAX_CHARS - BOT_REPLY_TAIL_CHARS - BOT_REPLY_CUT.length;
  return `${text.slice(0, head)}${BOT_REPLY_CUT}${text.slice(-BOT_REPLY_TAIL_CHARS)}`;
}
/** A chat that never goes quiet is archived once this many turns are waiting. */
const FLUSH_AT_MESSAGES = 200;
/** If archiving keeps failing, the oldest waiting turns are dropped beyond this many. */
const BUFFER_HARD_CAP = 1000;
const SKILL_INLINE_MAX_CHARS = 4000;
/** Subdirectory of the work directory root used by memory runs. Chat directories are named after chat ids, so it cannot clash. */
const MEMORY_WORKDIR = '_memory';

/**
 * Memory use cases: record the conversation, archive it into summaries, and select what to bring
 * into each turn. Memory belongs to users and chats, not to an agent: every agent shares it, and one
 * configured agent does the summarising.
 */
export class MemoryService {
  readonly enabled: boolean;
  private readonly config: MemoryConfig;
  private readonly store: MemoryStore;
  private readonly buffer: ConversationBuffer;
  private readonly runner: AgentTurnRunner;
  private readonly registry: AgentRegistry;
  private readonly sessions: FileSessionStore;
  private readonly log: (line: string) => void;
  private readonly deduper: MemoryContextDeduper;
  /** Chats whose flush in progress writes a summary for another agent to start from. */
  private readonly handoffFlushes = new Set<string>();
  /** For the flush in progress, per chat: the session its summary run counts as a turn of, and its time limit. */
  private readonly runLimits = new Map<string, { sessionKey?: string; timeoutMs?: number }>();
  /** Summary supplied by the caller for the flush in progress, per chat. */
  private readonly overrides = new Map<string, string>();
  /** Last known type of each chat ('p2p' or 'group'), for profile distillation. */
  private readonly chatTypes = new Map<string, string>();
  private readonly lastDistilledAt = new Map<string, number>();
  private readonly distilling = new Map<string, Promise<DistillationResult>>();

  constructor(deps: {
    config: MemoryConfig; store: MemoryStore; buffer: ConversationBuffer; runner: AgentTurnRunner; registry: AgentRegistry;
    sessions: FileSessionStore; log?: (line: string) => void;
  }) {
    this.config = deps.config;
    this.enabled = deps.config.memoryEnabled;
    this.store = deps.store;
    this.buffer = deps.buffer;
    this.runner = deps.runner;
    this.registry = deps.registry;
    this.sessions = deps.sessions;
    this.log = deps.log ?? (() => {});
    this.deduper = new MemoryContextDeduper({ windowMs: deps.config.memoryDedupWindowMs });
  }

  /** Connects the buffer's flush (manual and after inactivity) to the summariser. */
  start(): void {
    if (!this.enabled) return;
    this.buffer.setFlushHandler(async ({ chatId, threadId, messages }) => {
      const override = this.overrides.get(chatId);
      const raw = override ?? await this.summarise(chatId, threadId, messages, !this.handoffFlushes.has(chatId), this.runLimits.get(chatId));
      const { content, blockedClasses } = filterCredentialMaterial(raw);
      if (!content.trim()) {
        // Nothing safe to keep. Dropping the turns is better than retrying the same summary forever.
        this.log(`[memory] summary for one conversation withheld: it consisted of credential-like material (${blockedClasses.join(', ') || 'unknown class'})`);
        return {};
      }
      try {
        await this.store.saveEpisode(threadId ? 'thread' : 'chat', content.trim(), { chatId, ...(threadId ? { threadId } : {}) });
      } catch (err) {
        // The store looks at the text as a whole and can still find credential material the line filter missed.
        if (!(err instanceof MemoryCredentialMaterialError)) throw err;
        this.log('[memory] summary for one conversation withheld: the store refused it as credential-like material');
        return {};
      }
      // Profiles are refreshed from the summaries in the background; the flush does not wait for it.
      for (const userId of new Set(messages.filter((m) => m.role === 'user').map((m) => m.senderId))) {
        void this.maybeDistillProfile(userId, chatId, threadId).catch(() => undefined);
      }
      return { summary: content.trim() };
    });
    // What a previous process had not archived yet. Counts only: the turns themselves never go to the log.
    const chats = this.buffer.restore();
    if (chats > 0) {
      const turns = this.buffer.chatIds().reduce((n, chatId) => n + this.buffer.getMessages(chatId).length, 0);
      this.log(`[memory] restored ${turns} unarchived turns in ${chats} chat${chats === 1 ? '' : 's'} from before the restart`);
    }
  }

  stop(): void {
    this.buffer.stop();
  }

  recordUserMessage(message: LarkMessage): void {
    if (!this.enabled || message.messageType === 'reaction') return;
    const threadId = sessionThreadId(message);
    this.chatTypes.set(message.chatId, message.chatType);
    this.buffer.record(message.chatId, {
      role: 'user',
      senderId: message.senderId,
      text: message.currentUserText ?? message.text,
      timestamp: new Date(message.timestampMs ?? Date.now()).toISOString(),
      messageId: message.messageId,
      ...(threadId ? { threadId } : {}),
      messageType: message.messageType,
      timestampMs: message.timestampMs ?? Date.now(),
    });
    this.checkBufferSize(message.chatId);
  }

  /** A busy chat never reaches the inactivity timer; archive it by size, and never let the buffer grow without bound. */
  private checkBufferSize(chatId: string): void {
    const waiting = this.buffer.getMessages(chatId).length;
    if (waiting >= BUFFER_HARD_CAP) {
      const dropped = this.buffer.dropOldest(chatId, BUFFER_HARD_CAP / 2);
      this.log(`[memory] dropped ${dropped} of the oldest unarchived turns in one chat: archiving has not succeeded and the buffer was full`);
    }
    if (waiting >= FLUSH_AT_MESSAGES && waiting % FLUSH_AT_MESSAGES === 0) {
      void this.flush(chatId, { reason: 'auto' }).catch(() => undefined);
    }
  }

  /** `threadId` is the conversation's thread as `sessionThreadId` gives it, not the raw thread of a message. */
  recordBotReply(chatId: string, threadId: string | undefined, text: string): void {
    if (!this.enabled || !text.trim()) return;
    const now = Date.now();
    const scoped = threadId;
    this.buffer.record(chatId, {
      role: 'assistant',
      senderId: 'bot',
      text: clipBotReply(text),
      timestamp: new Date(now).toISOString(),
      ...(scoped ? { threadId: scoped } : {}),
      timestampMs: now,
    });
    this.checkBufferSize(chatId);
  }

  /** Archives the buffered conversation (one thread, or the whole chat) into a stored summary. */
  async flush(chatId: string, opts: {
    threadId?: string; reason: ConversationFlushReason; summaryOverride?: string; mainOnly?: boolean;
    /** The summary is what another agent will start from: write it on the default model, not the summary model. */
    forHandoff?: boolean;
    /** The summary run counts as a turn of this session, so /stop reaches it; and may take at most this long. */
    sessionKey?: string;
    timeoutMs?: number;
  }): Promise<FlushOutcome> {
    if (!this.enabled) return { status: 'empty' };
    if (opts.summaryOverride !== undefined) this.overrides.set(chatId, opts.summaryOverride);
    if (opts.forHandoff) this.handoffFlushes.add(chatId);
    if (opts.sessionKey || opts.timeoutMs) this.runLimits.set(chatId, { ...(opts.sessionKey ? { sessionKey: opts.sessionKey } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
    try {
      const result = await this.buffer.flushNow(chatId, {
        ...(opts.threadId ? { threadId: opts.threadId } : {}), ...(opts.mainOnly ? { mainOnly: true } : {}), reason: opts.reason,
      });
      if (result.status !== 'flushed') return { status: result.status };
      return { status: 'flushed', messageCount: result.messageCount, ...(result.summary ? { summary: result.summary } : {}) };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log(`[memory] flush failed (${opts.reason}): ${reason}`);
      return { status: 'failed', reason, ...(err instanceof SummaryRunError && err.aborted ? { aborted: true } : {}) };
    } finally {
      this.overrides.delete(chatId);
      this.handoffFlushes.delete(chatId);
      this.runLimits.delete(chatId);
    }
  }

  /**
   * Refreshes one user's profile from the recent summaries of a conversation. Off unless
   * LARK_PROFILE_DISTILLATION_ENABLED is set. Never throws.
   */
  maybeDistillProfile(userId: string, chatId: string, threadId?: string): Promise<DistillationResult> {
    if (!this.enabled || !this.config.profileDistillationEnabled) return Promise.resolve({ status: 'disabled' });
    if (!userId.startsWith('ou_')) return Promise.resolve({ status: 'skipped', reason: 'not a user' });
    const running = this.distilling.get(userId);
    if (running) return running;
    const run = this.distil(userId, chatId, threadId)
      .catch((err): DistillationResult => ({ status: 'error', reason: err instanceof Error ? err.message : String(err) }))
      .finally(() => this.distilling.delete(userId));
    this.distilling.set(userId, run);
    return run;
  }

  private async distil(userId: string, chatId: string, threadId: string | undefined): Promise<DistillationResult> {
    const now = Date.now();
    const last = this.lastDistilledAt.get(userId);
    if (last !== undefined && now - last < this.config.profileDistillationCooldownMs) return { status: 'skipped', reason: 'cooldown' };

    const recent = (await this.store.listEpisodes(chatId, threadId)).slice(-this.config.profileDistillationMaxEpisodes);
    if (recent.length < this.config.profileDistillationMinEpisodes) return { status: 'skipped', reason: 'not enough summaries yet' };

    // Counted from the attempt, as in the reference: a failing run is not retried on every flush.
    this.lastDistilledAt.set(userId, now);
    const outcome = await this.runMemoryPrompt(buildProfileDistillationPrompt({
      userId,
      currentProfile: await this.store.getProfile(userId, userId),
      episodeSummaries: recent.map((episode) => episode.content),
      // Not known (nothing has come in from this chat since the process started, as after a restart):
      // treated as a private chat, where facts are private unless clearly public. The other way round
      // would publish what was said one to one.
      chatType: (this.chatTypes.get(chatId) ?? 'p2p') === 'p2p' ? 'p2p' : 'group',
      l2Rules: await loadL2Rules(this.config.privacyRulesPath),
    }));
    if (!outcome.ok) {
      this.log(`[memory] profile distillation failed: ${outcome.failure ?? 'unknown'}`);
      return { status: 'error', reason: outcome.failure ?? 'agent run failed' };
    }
    const tiered = parseTieredProfile(outcome.text);
    if (!tiered) {
      // Storing free text as a "fact" would pollute the profile; drop it.
      this.log('[memory] profile distillation produced output that was not the expected JSON; nothing was stored');
      return { status: 'error', reason: 'unparseable output' };
    }
    const asList = (lines: string[]): string => lines.map((l) => l.trim()).filter(Boolean).map((l) => `- ${l}`).join('\n');
    if (tiered.public.length) await this.store.saveProfile(userId, asList(tiered.public), 'public', 'append');
    if (tiered.private.length) await this.store.saveProfile(userId, asList(tiered.private), 'private', 'append');
    return { status: 'done' };
  }

  /** Whether anything is waiting to be archived for this conversation. */
  hasBuffered(chatId: string, threadId?: string): boolean {
    if (!this.enabled) return false;
    const scoped = threadId;
    return this.buffer.getMessages(chatId).some((m) => !scoped || m.threadId === scoped);
  }

  /** What of this chat waits to be archived, and why it has not been. */
  archiveState(chatId: string): ArchiveState {
    return this.buffer.archiveState(chatId);
  }

  /** What is remembered about one user: their own lines only. */
  async listOwnMemory(userId: string, includePrivate: boolean): Promise<MemoryLine[]> {
    if (!this.enabled) return [];
    const tiers: Array<'public' | 'private'> = includePrivate ? ['public', 'private'] : ['public'];
    const out: MemoryLine[] = [];
    for (const tier of tiers) {
      for (const line of await this.store.listProfileLines(userId, tier)) out.push({ tier, hash: line.hash, text: line.text });
    }
    return out;
  }

  /** Deletes one of the user's own profile lines, optionally teaching the privacy rules to keep such content private. */
  async forget(userId: string, tier: 'public' | 'private', hash: string, promoteToRule: boolean): Promise<{ removed: boolean; ruleAdded: boolean; warning?: string }> {
    if (!this.enabled) return { removed: false, ruleAdded: false };
    const line = (await this.store.listProfileLines(userId, tier)).find((l) => l.hash === hash);
    if (!line) return { removed: false, ruleAdded: false };
    const removed = await this.store.removeProfileLine(userId, tier, hash);
    if (!removed || !promoteToRule) return { removed, ruleAdded: false };
    try {
      await addL2Rule(line.text, 'Always private', this.config.privacyRulesPath);
      return { removed, ruleAdded: true };
    } catch (err) {
      return { removed, ruleAdded: false, warning: err instanceof Error ? err.message : String(err) };
    }
  }

  /** Forgets what was already sent to the agent for this conversation, so the next turn gets memory in full. */
  resetInjection(chatId: string, threadId?: string): void {
    this.deduper.invalidate(createMemoryDedupScopeKey(chatId, threadId));
  }

  /**
   * The private-profile binding this turn needs from an agent session, or null outside groups.
   * The turn runner compares it with what the stored session was bound to — in the same queue as the
   * turn itself — and starts a new session when they differ.
   */
  requiredVisibility(message: LarkMessage): { policy: string; senderId?: string } | null {
    if (!this.enabled) return null;
    const binding = profileSessionBinding(message);
    if (!binding) return null;
    return { policy: binding.memoryVisibilityPolicy ?? '', ...(binding.memoryContextSenderId ? { senderId: binding.memoryContextSenderId } : {}) };
  }

  /**
   * Selects stored memory for this message and attaches it as `memory`. The message text is left as the
   * user wrote it. Both the full selection and the part that is new to a resumed session are returned;
   * which one is used is decided when the prompt is built, once it is known whether the session is new.
   */
  async enrich(message: LarkMessage): Promise<LarkMessage> {
    if (!this.enabled || message.messageType === 'reaction') return message;
    const threadId = sessionThreadId(message);
    const { threadId: _raw, ...withoutThread } = message;
    const scoped: LarkMessage = { ...withoutThread, ...(threadId ? { threadId } : {}) };

    try {
      const deps = { memoryStore: this.store, conversationBuffer: this.buffer, readBoundary: this.readBoundary, log: this.log };
      // First everything, through a throwaway de-duplicator; then what is new to the session, which also
      // records the selection as given.
      const full = await collectMemoryEnrichment(scoped, { ...deps, memoryDeduper: new MemoryContextDeduper({ windowMs: this.config.memoryDedupWindowMs }) });
      const deduped = await collectMemoryEnrichment(scoped, { ...deps, memoryDeduper: this.deduper });

      const { parentContent: _parent, memory: _stale, ...rest } = message;
      return {
        ...rest,
        ...(full.parentContent !== undefined ? { parentContent: full.parentContent } : {}),
        memory: {
          full: await this.inlineSkills(full.memoryContext),
          deduped: await this.inlineSkills(deduped.memoryContext),
          ...(full.profileContextPolicy ? { policy: full.profileContextPolicy } : {}),
          ...(full.recentThreadContext ? { recentTurns: full.recentThreadContext } : {}),
        },
      };
    } catch (err) {
      // A retrieval problem must never cost the user their answer. (Who may resume which session is
      // decided by the turn runner, not here, so skipping retrieval cannot mix up private context.)
      this.log(`[memory] retrieval skipped for message ${message.messageId}: ${err instanceof Error ? err.message : String(err)}`);
      return message;
    }
  }

  /**
   * A skill block names a file. Agents are not given the skills directory, so the file's text is put in
   * the block instead. Only files inside the skills directory are ever read.
   */
  private async inlineSkills(memoryContext: string): Promise<string> {
    const skillsDir = path.join(this.config.memoriesDir, 'skills');
    const pointer = /^→ (.+\.md)$/gm;
    let out = memoryContext;
    for (const match of memoryContext.matchAll(pointer)) {
      // Only the file name is taken from the block; the directory is always this store's skills directory.
      const name = path.basename(match[1]);
      let replacement = '';
      if (/^[a-z0-9-]+\.md$/.test(name)) {
        try {
          const text = await fs.readFile(path.join(skillsDir, name), 'utf8');
          replacement = text.length > SKILL_INLINE_MAX_CHARS ? `${text.slice(0, SKILL_INLINE_MAX_CHARS)}\n…(truncated)` : text;
        } catch {
          replacement = '';
        }
      }
      // A function: `$'`, `$&` and `$$` in a skill's text are not replacement patterns.
      const inlined = replacement.trim();
      out = out.replace(match[0], () => inlined);
    }
    return out;
  }

  private readonly readBoundary: BoundaryReader = async (chatId, threadId) => {
    const record = await this.sessions.get(buildSessionKey(chatId, threadId));
    return record?.boundary ?? null;
  };

  /**
   * One run of the memory agent with no session, on its summary model. A summary model that fails
   * (a name the CLI no longer knows, say) must not stop memory from working, so that run is repeated
   * once on the agent's default model.
   */
  private async runMemoryPrompt(prompt: string, useSummaryModel = true, limits: { sessionKey?: string; timeoutMs?: number } = {}): Promise<TurnOutcome> {
    const agentId = this.config.memoryAgent;
    const tiers = this.registry.get(agentId)?.capabilities.sandboxLevels ?? [];
    const run = (model: string | null): Promise<TurnOutcome> => this.runner.runOnce({
      agentId,
      prompt,
      model,
      sandbox: tiers.includes('read-only') ? 'read-only' : this.registry.effectiveSandbox(agentId),
      cwd: path.join(this.config.agentCwd, MEMORY_WORKDIR),
      // A summary is a short job. Left to a chat turn's limit, one that hangs holds an agent process for that long.
      timeoutMs: Math.min(this.config.memoryTimeoutMs, this.config.agentTimeoutMs),
      ...limits,
    });
    const summaryModel = useSummaryModel ? this.registry.summaryModel(agentId) : null;
    const outcome = await run(summaryModel);
    const sameModel = this.registry.resolveModel(agentId, summaryModel) === this.registry.resolveModel(agentId, null);
    // Only failures another model could cure: not a missing CLI, a cancelled run, one that ran out of time,
    // or an account that is not signed in or is being throttled.
    const notTheModel: Array<TurnOutcome['failure']> = ['agent-unavailable', 'aborted', 'timeout', 'spawn', 'auth', 'rate-limit'];
    if (outcome.ok || sameModel || notTheModel.includes(outcome.failure)) return outcome;
    this.log(`[memory] the summary model of ${agentId} failed (${outcome.failure ?? 'unknown'}); running once more on its default model`);
    return run(null);
  }

  private async summarise(
    chatId: string, threadId: string | undefined, messages: Parameters<typeof buildFlushPrompt>[1], useSummaryModel: boolean,
    limits: { sessionKey?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const outcome = await this.runMemoryPrompt(buildFlushPrompt(chatId, messages, threadId), useSummaryModel, limits);
    if (!outcome.ok) throw new SummaryRunError(`${outcome.agentDisplayName}: ${outcome.failure ?? 'failed'}${outcome.errorSummary ? ` (${outcome.errorSummary})` : ''}`, outcome.failure === 'aborted');
    return outcome.text;
  }
}
