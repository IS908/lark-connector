/**
 * Conversation session state. One record per Feishu chat, or per thread inside a chat.
 * The record belongs to the channel core; adapters never see it.
 */
export interface SessionRecord {
  key: string;
  chatId: string;
  threadId?: string;
  /** Agent chosen with /agent. Null means "use the chat default or the global default". */
  agent: string | null;
  /** The agent's own session id. Valid only for `sessionAgent` in `cwd`. */
  sessionId: string | null;
  sessionAgent: string | null;
  cwd: string | null;
  /** Model chosen with /model, per agent, stored exactly as the user typed it. */
  models: Record<string, string>;
  /** Summary written by the previous agent, consumed by the next turn. */
  pendingHandoff?: { from: string; summary: string; createdAt: number };
  /** Whether the operator rules were already injected into the current agent session. */
  rulesInjected: boolean;
  updatedAt: number;
}

/** Owner-configured defaults for one chat. */
export interface ChatDefault {
  agent?: string;
  model?: string;
  cwd?: string;
}

export function buildSessionKey(chatId: string, threadId?: string): string {
  return threadId ? `chat:${chatId}:thread:${threadId}` : `chat:${chatId}`;
}

export function emptySession(chatId: string, threadId?: string): SessionRecord {
  return {
    key: buildSessionKey(chatId, threadId),
    chatId,
    ...(threadId ? { threadId } : {}),
    agent: null,
    sessionId: null,
    sessionAgent: null,
    cwd: null,
    models: {},
    rulesInjected: false,
    updatedAt: 0,
  };
}

/** In-chat choice, then the chat's configured default, then the global default. */
export function resolveAgent(record: SessionRecord | null, chatDefault: ChatDefault | undefined, globalDefault: string): string {
  return record?.agent ?? chatDefault?.agent ?? globalDefault;
}

export function resolveCwd(chatDefault: ChatDefault | undefined, globalCwd: string): string {
  return chatDefault?.cwd ?? globalCwd;
}

/**
 * The stored session id, but only if it was created by this agent in this directory.
 * A session id is never handed to a different agent.
 */
export function resumableSessionId(record: SessionRecord, agent: string, cwd: string): string | null {
  if (!record.sessionId || record.sessionAgent !== agent || record.cwd !== cwd) return null;
  return record.sessionId;
}

/** Forgets the agent session so the next turn starts a new one. Agent choice, models and handoff stay. */
export function withNewSession(record: SessionRecord): SessionRecord {
  return { ...record, sessionId: null, sessionAgent: null, rulesInjected: false };
}
