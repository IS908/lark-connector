import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { chatDirName, deniedPaths, readBoundary, type ReadBoundary } from '../domain/chat-files.js';
import {
  buildSessionKey, emptySession, resolveAgent, resolveCwd, resumableSessionId, withNewSession, type ChatDefault, type SessionRecord,
} from '../domain/session.js';
import { buildChildEnv, runAgentProcess, type AgentProcessResult } from '../infra/agents/process-runner.js';
import type { AgentRegistry } from '../infra/agents/registry.js';
import type { ChatDefaultsStore } from '../infra/store/chat-defaults.js';
import type { FileSessionStore } from '../infra/store/session-store.js';
import type { AgentAdapter, AgentCapabilities, AgentEvent, AgentFailureKind, AgentTurnRequest, SandboxLevel } from '../ports/agent.js';

export type TurnFailure = 'agent-unavailable' | 'timeout' | 'aborted' | 'empty-output' | 'spawn' | AgentFailureKind;

export interface TurnUsage {
  /** The tokens used as the CLI reports them: summed over every model call, for some CLIs over the whole conversation. */
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
  /** What the conversation holds after the turn, and how much its model can hold. */
  contextTokens?: number;
  contextWindow?: number;
}

export interface TurnOutcome {
  ok: boolean;
  text: string;
  agentId: string;
  agentDisplayName: string;
  model: string | null;
  usage: TurnUsage;
  failure?: TurnFailure;
  errorSummary?: string;
  /** The stored session could not be resumed, so this turn started over. */
  contextReset: boolean;
  /** This turn ran in a session the agent had not seen before. */
  newSession: boolean;
  /** Working directory the agent ran in. */
  cwd: string;
  /** Permission tier the turn ran at. */
  sandbox: SandboxLevel;
  durationMs: number;
  /** The agent's own session id for this run, when it reported one. Only `runOnce` fills this in. */
  sessionId?: string | null;
  /** The extra directories a chat turn's agent could write to: where files it wants to send may be. */
  grantedDirs?: string[];
}

/** What the prompt builder needs to know about the turn it is building for. */
export interface PromptContext {
  newSession: boolean;
  /** The agent this turn runs on and the model it is asked to use (null: the agent's default). */
  agentId: string;
  model: string | null;
  agentDisplayName: string;
  /** `compacted`: the summary is of this conversation's own earlier session, not another agent's. */
  handoff?: { from: string; summary: string; compacted?: boolean };
  /** True when operator rules must be included (first turn of an agent session). */
  injectRules: boolean;
  imageInput: AgentCapabilities['imageInput'];
  sandbox: SandboxLevel;
  /**
   * Present when the agent has to be told that this conversation hangs under a scheduled task's report:
   * on the first reply that continues the run's own session (`continuesRun`), and whenever such a
   * conversation has to start a new session instead.
   */
  job?: { name: string; continuesRun: boolean };
}

export interface ChatTurnInput {
  chatId: string;
  threadId?: string;
  buildPrompt: (ctx: PromptContext) => string;
  imagePaths: string[];
  extraWritableDirs: string[];
  extraReadableDirs: string[];
  /** Extra environment for the child (action channel file and token). */
  env: Record<string, string>;
  scratchDir?: string;
  /**
   * A directory shared by the turns of this conversation that is still there after the turn. Given
   * instead of `extraWritableDirs` to an agent that keeps the directories it was given.
   */
  conversationDir?: string;
  onEvent?: (event: AgentEvent) => void;
  /**
   * Whose private context this turn may carry (group chats with memory). A stored session bound to
   * anything else is not resumed; the session this turn uses is bound to this value.
   */
  visibility?: { policy: string; senderId?: string } | null;
}

export interface OnceInput {
  agentId: string;
  model?: string | null;
  prompt: string;
  sandbox: SandboxLevel;
  cwd: string;
  resumeSessionId?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** When given, the run counts as that session being busy: /stop can end it and commands are held off. */
  sessionKey?: string;
  /** Directories besides `cwd` that belong to this run and that it may read. */
  extraReadableDirs?: string[];
}

export interface TurnTarget {
  agentId: string;
  cwd: string;
  /** Model as the user or configuration named it, before alias resolution. */
  modelName: string | null;
  model: string | null;
}

type RunnerConfig = Pick<AppConfig, 'defaultAgent' | 'agentCwd' | 'agentTimeoutMs' | 'maxConcurrentTurns' | 'agentMaxConcurrent'
  | 'home' | 'envPath' | 'accessControlConfigPath' | 'chatDefaultsPath' | 'sessionsDir' | 'debugLogPath' | 'memoriesDir' | 'privacyRulesPath'
  | 'inboxDir' | 'turnsDir'>;

/**
 * The connector's own files that no agent run should read: credentials, lists, session records, logs,
 * memory. The work directory, the per-turn directory and the attachment inbox are not on this list: they
 * hold the chats' files and are covered by `chatAreas`.
 */
export function protectedPaths(config: RunnerConfig): string[] {
  return [config.envPath, config.accessControlConfigPath, config.chatDefaultsPath, config.sessionsDir, path.dirname(config.debugLogPath),
    config.memoriesDir, config.privacyRulesPath, path.join(config.home, 'jobs'), outboxDir(config)];
}

/** Where a file is copied after it was checked and before it is uploaded. Holds any chat's files for a moment, so no agent run may read it. */
export function outboxDir(config: Pick<AppConfig, 'home'>): string {
  return path.join(config.home, 'outbox');
}

const containsOrIs = (parent: string, child: string): boolean => {
  const p = path.resolve(parent);
  const c = path.resolve(child);
  return c === p || c.startsWith(p.endsWith(path.sep) ? p : p + path.sep);
};

/**
 * The areas that hold every chat's files: attachments, per-turn directories, work directories. A turn may
 * read only its own directories inside them.
 * The work directory root is left out when it contains the data directory or the user's home directory:
 * denying a root that broad would stop an agent from reading its own tools and configuration.
 */
export function chatAreas(config: Pick<AppConfig, 'home' | 'inboxDir' | 'turnsDir' | 'agentCwd'>, userHome: string = os.homedir()): string[] {
  const rootIsTooBroad = containsOrIs(config.agentCwd, config.home) || containsOrIs(config.agentCwd, userHome);
  return [config.inboxDir, config.turnsDir, ...(rootIsTooBroad ? [] : [config.agentCwd])];
}

/** What one turn may not read, and its own directories that stay readable. */
export function turnBoundary(config: RunnerConfig, own: string[]): ReadBoundary {
  return readBoundary({ protectedPaths: protectedPaths(config), chatAreas: chatAreas(config), own });
}

/**
 * Which agent, directory and model a chat's next turn would use.
 * Unless the owner configured a directory for the chat, each chat works in its own directory under the
 * work directory root, so files one chat's agent writes are never picked up by another chat's agent.
 */
export function resolveTarget(
  record: SessionRecord | null, chatDefault: ChatDefault | undefined, config: Pick<AppConfig, 'defaultAgent' | 'agentCwd'>, registry: AgentRegistry,
): TurnTarget {
  const agentId = resolveAgent(record, chatDefault, config.defaultAgent);
  // A conversation under a task report keeps the task's model; the chat's default model is not the task's.
  const chatModel = !record?.job && (chatDefault?.agent ?? config.defaultAgent) === agentId ? chatDefault?.model : undefined;
  const modelName = record?.models[agentId] ?? chatModel ?? null;
  const defaultCwd = record ? path.join(config.agentCwd, chatDirName(record.chatId)) : config.agentCwd;
  return { agentId, cwd: resolveCwd(chatDefault, defaultCwd, record), modelName, model: registry.resolveModel(agentId, modelName) };
}

class AbortedWhileWaiting extends Error {}

class Semaphore {
  private active = 0;
  private readonly waiters: Array<{ grant: () => void; cancel: () => void }> = [];

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(new AbortedWhileWaiting());
    if (this.active < this.limit) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        grant: (): void => {
          signal?.removeEventListener('abort', waiter.cancel);
          resolve();
        },
        cancel: (): void => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new AbortedWhileWaiting());
        },
      };
      this.waiters.push(waiter);
      signal?.addEventListener('abort', waiter.cancel, { once: true });
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next.grant(); // the slot passes straight to the next waiter
    else this.active--;
  }
}

interface Attempt {
  outcome: TurnOutcome;
  sessionId: string | null;
}

/**
 * Runs agent turns. Owns everything the adapters do not: which agent a chat uses,
 * the session id bookkeeping, concurrency limits, the one-time retry when a stored
 * session can no longer be resumed, and stopping a running turn.
 */
export class AgentTurnRunner {
  private readonly registry: AgentRegistry;
  private readonly sessions: FileSessionStore;
  private readonly chatDefaults: ChatDefaultsStore;
  private readonly config: RunnerConfig;
  private readonly spawn: typeof runAgentProcess;
  private readonly env: NodeJS.ProcessEnv;
  private readonly global: Semaphore;
  private readonly perAgent = new Map<string, Semaphore>();
  private readonly running = new Map<string, AbortController>();
  /** Every run in flight, keyed or not, so shutdown can stop and wait for all of them. */
  private readonly active = new Set<AbortController>();
  /** Tail of the per-session chain: a session never has two agent processes at once. */
  private readonly lanes = new Map<string, Promise<unknown>>();

  constructor(deps: {
    registry: AgentRegistry; sessions: FileSessionStore; chatDefaults: ChatDefaultsStore; config: RunnerConfig;
    spawn?: typeof runAgentProcess; env?: NodeJS.ProcessEnv;
  }) {
    this.registry = deps.registry;
    this.sessions = deps.sessions;
    this.chatDefaults = deps.chatDefaults;
    this.config = deps.config;
    this.spawn = deps.spawn ?? runAgentProcess;
    this.env = deps.env ?? process.env;
    this.global = new Semaphore(deps.config.maxConcurrentTurns);
  }

  /** True from the moment a turn for this session is accepted until it has finished. */
  isRunning(sessionKey: string): boolean {
    return this.running.has(sessionKey) || this.lanes.has(sessionKey);
  }

  /** Stops the turn running for this session, if any. */
  abort(sessionKey: string): boolean {
    const controller = this.running.get(sessionKey);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /**
   * Runs `fn` as if it were a turn of this session: it waits for the turn in progress, later turns
   * wait for it, and the session counts as busy meanwhile. For operations that change what the next
   * turn must see, such as starting a new conversation.
   */
  withSessionLock<T>(sessionKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.lanes.get(sessionKey) ?? Promise.resolve();
    const next: Promise<T> = previous.catch(() => undefined).then(async () => {
      try {
        return await fn();
      } finally {
        if (this.lanes.get(sessionKey) === next) this.lanes.delete(sessionKey);
      }
    });
    this.lanes.set(sessionKey, next);
    return next;
  }

  /** Stops every running turn. Returns how many were running. Used at shutdown. */
  abortAll(): number {
    const controllers = [...this.active];
    for (const controller of controllers) controller.abort();
    return controllers.length;
  }

  /** Resolves true once nothing is running, or false if that takes longer than `timeoutMs`. */
  async waitIdle(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.active.size > 0) {
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return true;
  }

  /** Runs one chat turn. Turns of the same session are run one after another, in arrival order. */
  runChatTurn(input: ChatTurnInput): Promise<TurnOutcome> {
    const key = buildSessionKey(input.chatId, input.threadId);
    const previous = this.lanes.get(key) ?? Promise.resolve();
    const next: Promise<TurnOutcome> = previous.catch(() => undefined).then(async () => {
      try {
        return await this.runChatTurnNow(input, key);
      } finally {
        // Cleared before the caller sees the result, so the session is not reported busy a moment too long.
        if (this.lanes.get(key) === next) this.lanes.delete(key);
      }
    });
    this.lanes.set(key, next);
    return next;
  }

  private async runChatTurnNow(input: ChatTurnInput, key: string): Promise<TurnOutcome> {
    const started = Date.now();
    const record = (await this.sessions.get(key)) ?? emptySession(input.chatId, input.threadId);
    const target = resolveTarget(record, this.chatDefaults.get(input.chatId), this.config, this.registry);
    const adapter = this.registry.get(target.agentId);
    const status = this.registry.status(target.agentId);
    const fail = (failure: TurnFailure, errorSummary: string): TurnOutcome => ({
      ok: false, text: '', agentId: target.agentId, agentDisplayName: adapter?.displayName ?? target.agentId, model: target.model, usage: {},
      failure, errorSummary, contextReset: false, newSession: false, cwd: target.cwd,
      sandbox: this.registry.effectiveSandbox(target.agentId), durationMs: Date.now() - started,
    });

    if (!adapter || !status) return fail('agent-unavailable', `unknown agent "${target.agentId}"`);
    if (!status.available) return fail('agent-unavailable', status.reason ?? 'not available');

    const cwdProblem = await this.ensureCwd(target.cwd);
    if (cwdProblem) return fail('spawn', cwdProblem);

    const controller = new AbortController();
    this.running.set(key, controller);
    this.active.add(controller);
    try {
      const sandbox = this.registry.effectiveSandbox(target.agentId);
      // The read-only tier has no action channel: the agent gets neither its location nor write access to it.
      const withActions = sandbox !== 'read-only';
      const required = input.visibility ?? null;
      const bound = record.memoryVisibility;
      // Decided here, in the session's own queue: a turn never resumes a session that was given
      // someone else's private lines, however the two messages were interleaved on the way in.
      // The session a scheduled run left behind was given nobody's private lines, so the first person
      // to reply under its report may continue it; from then on it is bound like any other.
      const untouchedRun = !bound && Boolean(record.job) && !record.job?.continued;
      const firstReplyUnderReport = untouchedRun && required !== null;
      const visibilityMatches = !required || untouchedRun || (bound?.policy === required.policy && bound?.senderId === required.senderId);
      const resumeId = visibilityMatches ? resumableSessionId(record, target.agentId, target.cwd) : null;
      const handoff = record.pendingHandoff
        ? { from: record.pendingHandoff.from, summary: record.pendingHandoff.summary, ...(record.pendingHandoff.compacted ? { compacted: true } : {}) }
        : undefined;

      const scratchDir = input.scratchDir ?? target.cwd;
      const keepsDirs = adapter.capabilities.keepsAddedDirs && Boolean(input.conversationDir);
      const writableDirs = !withActions ? [] : keepsDirs ? [input.conversationDir!] : input.extraWritableDirs;
      // A conversation under a task report works in the task's directory; like the run, it may read the chat's files.
      const readableDirs = [...input.extraReadableDirs, ...(record.workdir ? await this.existingChatDir(input.chatId, target.cwd) : [])];
      const readLimits = this.readLimits([target.cwd, scratchDir, ...writableDirs, ...readableDirs]);
      const jobNote = (resumeSessionId: string | null): PromptContext['job'] => {
        if (!record.job) return undefined;
        if (resumeSessionId === null) return { name: record.job.name, continuesRun: false };
        return record.job.continued ? undefined : { name: record.job.name, continuesRun: true };
      };

      const attempt = (resumeSessionId: string | null): Promise<Attempt> => {
        const prompt = input.buildPrompt({
          newSession: resumeSessionId === null, agentId: adapter.id, model: target.model,
          agentDisplayName: adapter.displayName, handoff, injectRules: resumeSessionId === null,
          imageInput: adapter.capabilities.imageInput, sandbox,
          ...(jobNote(resumeSessionId) ? { job: jobNote(resumeSessionId) } : {}),
        });
        return this.execute(adapter, {
          prompt, cwd: target.cwd, resumeSessionId, model: target.model, sandbox,
          imagePaths: adapter.capabilities.imageInput === 'flag' ? input.imagePaths : [],
          extraWritableDirs: writableDirs, extraReadableDirs: readableDirs,
          inheritUserConfig: this.registry.settings(adapter.id).inheritUserConfig,
          scratchDir, command: this.registry.settings(adapter.id).command,
          env: buildChildEnv(this.env, withActions ? input.env : {}), ...readLimits,
        }, { timeoutMs: this.config.agentTimeoutMs, signal: controller.signal, onEvent: input.onEvent, started });
      };

      if (firstReplyUnderReport && resumeId !== null) {
        // Recorded before the agent starts: even a reply that is cut short may leave this person's
        // private lines in the run's session, and nobody else may continue it after that.
        // Whether the agent was told that the task is over is tracked apart from this (`job.continued`):
        // a reply that never reached the agent has told it nothing.
        await this.sessions.update(key, input.chatId, input.threadId, (current) => ({ ...current, memoryVisibility: required }));
      }

      let result = await attempt(resumeId);
      let contextReset = false;
      if (result.outcome.failure === 'resume-invalid' && resumeId !== null) {
        await this.sessions.update(key, input.chatId, input.threadId, withNewSession);
        contextReset = true;
        result = await attempt(null);
      }

      const { outcome, sessionId } = result;
      const finished = outcome.ok || outcome.failure === 'empty-output';
      // Remember where the conversation lives whenever the agent told us — also when the turn was stopped or
      // timed out, so the next message continues it instead of starting from nothing.
      if (finished || (sessionId && outcome.failure !== 'resume-invalid')) {
        await this.sessions.update(key, input.chatId, input.threadId, (current) => {
          // A handoff summary counts as delivered only when the turn ran to a normal end.
          const { pendingHandoff, ...rest } = current;
          return {
            ...rest,
            ...(pendingHandoff && !finished ? { pendingHandoff } : {}),
            sessionId: sessionId ?? (outcome.newSession ? null : current.sessionId),
            sessionAgent: target.agentId,
            cwd: target.cwd,
            rulesInjected: finished ? true : current.rulesInjected,
            ...(required ? { memoryVisibility: required } : {}),
            ...(current.job ? { job: { ...current.job, continued: true } } : {}),
          };
        });
      }
      return { ...outcome, contextReset, grantedDirs: writableDirs, durationMs: Date.now() - started };
    } finally {
      this.active.delete(controller);
      if (this.running.get(key) === controller) this.running.delete(key);
    }
  }

  /** One prompt in, final text out. Never reads or writes a chat's session record. */
  async runOnce(input: OnceInput): Promise<TurnOutcome> {
    const started = Date.now();
    const adapter = this.registry.get(input.agentId);
    const status = this.registry.status(input.agentId);
    const model = this.registry.resolveModel(input.agentId, input.model ?? null);
    const fail = (failure: TurnFailure, errorSummary: string): TurnOutcome => ({
      ok: false, text: '', agentId: input.agentId, agentDisplayName: adapter?.displayName ?? input.agentId, model, usage: {},
      failure, errorSummary, contextReset: false, newSession: false, cwd: input.cwd, sandbox: input.sandbox, durationMs: Date.now() - started,
    });
    if (!adapter || !status) return fail('agent-unavailable', `unknown agent "${input.agentId}"`);
    if (!status.available) return fail('agent-unavailable', status.reason ?? 'not available');
    const cwdProblem = await this.ensureCwd(input.cwd);
    if (cwdProblem) return fail('spawn', cwdProblem);

    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    if (input.signal?.aborted) controller.abort();
    else input.signal?.addEventListener('abort', forwardAbort, { once: true });
    this.active.add(controller);
    if (input.sessionKey) this.running.set(input.sessionKey, controller);
    try {
      const { outcome, sessionId } = await this.execute(adapter, {
        prompt: input.prompt, cwd: input.cwd, resumeSessionId: input.resumeSessionId ?? null, model, sandbox: input.sandbox,
        imagePaths: [], extraWritableDirs: [], extraReadableDirs: input.extraReadableDirs ?? [],
        inheritUserConfig: this.registry.settings(adapter.id).inheritUserConfig,
        scratchDir: input.cwd, command: this.registry.settings(adapter.id).command, env: buildChildEnv(this.env, {}),
        ...this.readLimits([input.cwd, ...(input.extraReadableDirs ?? [])]),
      }, { timeoutMs: input.timeoutMs ?? this.config.agentTimeoutMs, signal: controller.signal, started });
      return { ...outcome, sessionId, durationMs: Date.now() - started };
    } finally {
      input.signal?.removeEventListener('abort', forwardAbort);
      this.active.delete(controller);
      if (input.sessionKey && this.running.get(input.sessionKey) === controller) this.running.delete(input.sessionKey);
    }
  }

  /** Directories under the work directory root are created on demand; a configured project directory must already exist. */
  /** The read boundary of one run, in the form a request carries it. */
  private readLimits(own: string[]): Pick<AgentTurnRequest, 'deniedReadPaths' | 'allowedReadPaths'> {
    const boundary = turnBoundary(this.config, own);
    return { deniedReadPaths: deniedPaths(boundary), allowedReadPaths: boundary.allowed };
  }

  /** The chat's directory under the work root — what a task's run may read — if it exists and is not where the turn already runs. */
  private async existingChatDir(chatId: string, cwd: string): Promise<string[]> {
    const dir = path.join(this.config.agentCwd, chatDirName(chatId));
    if (dir === cwd) return [];
    return fs.stat(dir).then((s) => (s.isDirectory() ? [dir] : []), () => []);
  }

  private async ensureCwd(cwd: string): Promise<string | null> {
    try {
      const root = this.config.agentCwd;
      if (cwd === root || cwd.startsWith(root + path.sep)) await fs.mkdir(cwd, { recursive: true, mode: 0o700 });
      const stat = await fs.stat(cwd);
      return stat.isDirectory() ? null : `working directory is not a directory: ${cwd}`;
    } catch {
      return `working directory does not exist: ${cwd}`;
    }
  }

  private agentSemaphore(agentId: string): Semaphore {
    let semaphore = this.perAgent.get(agentId);
    if (!semaphore) {
      semaphore = new Semaphore(this.registry.settings(agentId).maxConcurrent ?? this.config.agentMaxConcurrent);
      this.perAgent.set(agentId, semaphore);
    }
    return semaphore;
  }

  private async execute(
    adapter: AgentAdapter, request: AgentTurnRequest,
    opts: { timeoutMs: number; signal?: AbortSignal; onEvent?: (event: AgentEvent) => void; started: number },
  ): Promise<Attempt> {
    const base = {
      text: '', agentId: adapter.id, agentDisplayName: adapter.displayName, model: request.model, usage: {} as TurnUsage,
      contextReset: false, newSession: request.resumeSessionId === null, cwd: request.cwd, sandbox: request.sandbox, durationMs: 0,
    };
    const failed = (failure: TurnFailure, errorSummary: string, usage: TurnUsage = {}, sessionId: string | null = null): Attempt =>
      ({ outcome: { ...base, ok: false, usage, failure, errorSummary }, sessionId });

    // Per-agent slot first: a backlog on one agent must wait on that agent's limit, not occupy the
    // global slots that other agents need.
    const agentSlots = this.agentSemaphore(adapter.id);
    try {
      await agentSlots.acquire(opts.signal);
    } catch {
      return failed('aborted', 'stopped before it started');
    }
    try {
      await this.global.acquire(opts.signal);
    } catch {
      agentSlots.release();
      return failed('aborted', 'stopped before it started');
    }

    let run: AgentProcessResult;
    try {
      const invocation = adapter.buildInvocation(request);
      run = await this.spawn({
        invocation, cwd: request.cwd, parser: adapter.createEventParser(request),
        timeoutMs: opts.timeoutMs, signal: opts.signal, onEvent: opts.onEvent,
      });
    } catch (err) {
      return failed('unknown', err instanceof Error ? err.message : String(err));
    } finally {
      this.global.release();
      agentSlots.release();
    }

    let sessionId: string | null = null;
    let model = request.model;
    let usage: TurnUsage = {};
    let final: Extract<AgentEvent, { kind: 'result' }> | undefined;
    for (const event of run.events) {
      if (event.kind === 'session') {
        sessionId = event.sessionId;
        model = event.model ?? model;
      } else if (event.kind === 'usage') {
        usage = {
          inputTokens: event.inputTokens, cachedTokens: event.cachedTokens, outputTokens: event.outputTokens,
          ...(event.contextTokens === undefined ? {} : { contextTokens: event.contextTokens }),
          ...(event.contextWindow === undefined ? {} : { contextWindow: event.contextWindow }),
        };
      } else if (event.kind === 'result') {
        final = event;
      }
    }
    if (sessionId && usage.contextTokens === undefined && adapter.readContextUsage && !run.spawnError) {
      // Only for the footer and the log: a size that cannot be read is left out, never a reason to fail the turn.
      const read = await adapter.readContextUsage(sessionId, request).catch(() => null);
      if (read) usage = { ...usage, contextTokens: read.contextTokens, ...(read.contextWindow === undefined ? {} : { contextWindow: read.contextWindow }) };
    }
    const withModel = (attempt: Attempt): Attempt => ({ ...attempt, outcome: { ...attempt.outcome, model } });

    if (run.spawnError) return failed('spawn', run.spawnError.message);
    if (run.aborted) return withModel(failed('aborted', 'stopped', usage, sessionId));
    if (run.timedOut) return withModel(failed('timeout', `no result within ${Math.round(opts.timeoutMs / 1000)}s`, usage, sessionId));

    if (final?.ok) {
      const text = (final.text ?? '').trim();
      if (!text) return withModel(failed('empty-output', 'the agent finished without any output', usage, sessionId));
      return { outcome: { ...base, ok: true, text, model, usage }, sessionId };
    }
    // Classify from what the CLI itself reported, never from the transcript on stdout.
    const kind = adapter.classifyFailure({ code: run.exitCode, stderrTail: run.stderrTail, stdoutTail: '', resultError: final?.error });
    return withModel(failed(kind, final?.error ?? `exit code ${run.exitCode ?? 'unknown'}`, usage, sessionId));
  }
}
