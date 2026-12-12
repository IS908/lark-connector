import type { SandboxLevel } from '../domain/sandbox.js';

export type { SandboxLevel } from '../domain/sandbox.js';

/**
 * Agent adapter contract.
 *
 * An adapter is stateless and does exactly two things: turn a turn request
 * into a child-process invocation, and translate that CLI's event stream into
 * the neutral events below. Processes, timeouts, sessions and Feishu delivery
 * belong to the channel core.
 */
export interface AgentCapabilities {
  resume: boolean;
  /** How this agent receives images: a CLI flag, a path written into the prompt, or not at all. */
  imageInput: 'flag' | 'path-in-prompt' | 'none';
  /** Tiers this agent can honour. A configured tier outside this list disables the agent. */
  sandboxLevels: SandboxLevel[];
  /** 'os': the write boundary is enforced by the operating system. 'rules': it is not a hard boundary. */
  sandboxEnforcement: 'os' | 'rules';
  /** Whether the agent can run without loading the user's global configuration. */
  isolation: boolean;
  listModels: boolean;
  /** Whether the agent can be kept from reading given files and directories: 'enforced' or not at all. */
  readDeny: 'enforced' | 'none';
  /**
   * The CLI keeps every directory it was given for the rest of the conversation and stops running
   * commands once one of them is gone. Such an agent is given a directory that outlives the turn.
   */
  keepsAddedDirs: boolean;
}

export interface AgentTurnRequest {
  prompt: string;
  cwd: string;
  resumeSessionId: string | null;
  /** Model id after alias resolution, or null for the CLI default. */
  model: string | null;
  sandbox: SandboxLevel;
  imagePaths: string[];
  /** Directories the agent must be able to write besides cwd (the action channel directory). */
  extraWritableDirs: string[];
  /** Directories the agent must be able to read besides cwd (inbound attachments). */
  extraReadableDirs: string[];
  inheritUserConfig: boolean;
  /** Per-turn temporary directory owned by the core. */
  scratchDir: string;
  /** Command override from configuration, or null for the adapter's default. */
  command: string | null;
  /** Complete environment for the child. Already stripped of channel credentials. */
  env: Record<string, string>;
  /**
   * Files and directories the agent must not read: the connector's own credentials, lists, sessions, logs, memory,
   * and the areas that hold every chat's files.
   */
  deniedReadPaths: string[];
  /** Directories inside `deniedReadPaths` that stay readable: the turn's own. Absent means none. */
  allowedReadPaths?: string[];
}

export interface AgentInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin: string | null;
}

export type AgentEvent =
  | { kind: 'session'; sessionId: string; model?: string }
  | { kind: 'text'; text: string }
  | {
    kind: 'tool'; phase: 'start' | 'end'; name: string;
    /** The input in brief, for logs. */
    summary?: string;
    /**
     * One field of the input, for people to see while the turn runs: the command, what is searched for,
     * the file touched, the address fetched. Never the input as a whole. Absent when no such field exists.
     */
    detail?: string;
    /** Set when `detail` is a shell command, of which the programs can be named without their arguments. */
    detailKind?: 'command';
  }
  | {
    kind: 'usage';
    /**
     * The tokens used, as the CLI reports them at the end of a turn: summed over every model call, and
     * for some CLIs over the whole conversation so far when a session is resumed. Input includes the
     * cached part. For the log only; never a measure of what the conversation holds.
     */
    inputTokens?: number; cachedTokens?: number; outputTokens?: number;
    /** What the conversation holds after the turn: the input and output of its last model call. */
    contextTokens?: number;
    /** How much the model the conversation runs on can hold, when the CLI says. */
    contextWindow?: number;
  }
  | { kind: 'result'; ok: boolean; text?: string; error?: string };

export interface AgentExit {
  code: number | null;
  stderrTail: string;
  stdoutTail: string;
  /** Error text from the adapter's own parsed result event, when classifying a failure. */
  resultError?: string;
}

export interface AgentEventParser {
  /** One stdout line. Lines the adapter does not understand yield no events and never throw. */
  push(stdoutLine: string): AgentEvent[];
  /** Called once after the process exits; emits the final `result` if the stream did not. */
  finish(exit: AgentExit): AgentEvent[];
}

export type AgentFailureKind = 'resume-invalid' | 'auth' | 'rate-limit' | 'unknown';

export interface AgentModelInfo {
  id: string;
  label?: string;
}

export interface AgentProbeResult {
  available: boolean;
  version?: string;
  detail?: string;
}

export interface AgentAdapter {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  /** Aliases the adapter ships with; configuration aliases take precedence. */
  readonly defaultModelAliases?: Record<string, string>;
  /**
   * A cheaper model of this agent that is good enough to write memory summaries. Configuration takes
   * precedence. Leave it out when the CLI has no name for one that stays valid across versions.
   */
  readonly defaultSummaryModel?: string;
  buildInvocation(req: AgentTurnRequest): AgentInvocation;
  createEventParser(req: AgentTurnRequest): AgentEventParser;
  classifyFailure(exit: AgentExit): AgentFailureKind;
  probe(command: string | null): Promise<AgentProbeResult>;
  listModels?(command: string | null): Promise<AgentModelInfo[]>;
  /**
   * For a CLI whose output does not say what the conversation holds (`contextTokens` of the usage
   * event): reads it from wherever the CLI keeps it, after the turn. Null when it cannot be told.
   */
  readContextUsage?(sessionId: string, req: AgentTurnRequest): Promise<{ contextTokens: number; contextWindow?: number } | null>;
}
