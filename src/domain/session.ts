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
  /**
   * Where the current stretch of conversation begins. Bumped by /new; memory uses it to leave out
   * buffered turns and quoted content from before the cut.
   */
  boundary?: { generation: number; cutoffMessageId?: string; cutoffTimestampMs?: number };
  /**
   * Whose private profile lines the current agent session has seen (group chats). A turn from a
   * different sender, or under a different policy, must not resume that session.
   */
  memoryVisibility?: { policy: string; senderId?: string };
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

/**
 * Thread id used for session and memory bookkeeping. Only real topic threads (`omt_…`) split a chat
 * into separate conversations; a quote-reply carries the quoted message id (`om_…`) as its thread and
 * stays in the chat's conversation, so the chosen agent and the context follow the user.
 */
export function sessionThreadId(message: { threadId?: string }): string | undefined {
  return message.threadId?.startsWith('omt_') ? message.threadId : undefined;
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

/**
 * Forgets the agent session so the next turn starts a new one. Agent choice, models, handoff and the
 * conversation boundary stay; the memory visibility binding belongs to the old session and goes.
 */
export function withNewSession(record: SessionRecord): SessionRecord {
  const { memoryVisibility: _old, ...rest } = record;
  return { ...rest, sessionId: null, sessionAgent: null, rulesInjected: false };
}
