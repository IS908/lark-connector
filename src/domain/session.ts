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
  /**
   * Summary of the conversation so far, consumed by the next turn: written by the previous agent on a
   * handoff, or — `compacted` — of this agent's own session, which /compact replaced by a new one.
   */
  pendingHandoff?: { from: string; summary: string; createdAt: number; compacted?: boolean };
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
  /**
   * Set on a conversation that hangs under the report of a scheduled task: replies to that report.
   * It starts from the agent session of the run that wrote the report. `continued` turns true once a
   * reply has been answered in that session.
   */
  job?: { id: string; name: string; continued: boolean };
  /** A fixed working directory for this conversation, instead of the chat's. */
  workdir?: string;
  /** This record only points at another thread of the same chat: a further message of the same report. */
  aliasOf?: string;
  /**
   * Set on the record of one agent's own session inside a conversation: the agent that is asked on the
   * side there (/ask), while the conversation stays with its own agent. See `buildSideSessionKey`.
   */
  sideAgent?: string;
  updatedAt: number;
}

/** Owner-configured defaults for one chat. */
export interface ChatDefault {
  agent?: string;
  model?: string;
  cwd?: string;
}

/** `chatType` of a conversation that is a comment thread in a cloud document, not a chat. */
export const DOC_COMMENT_CHAT_TYPE = 'doc_comment';

export function buildSessionKey(chatId: string, threadId?: string): string {
  return threadId ? `chat:${chatId}:thread:${threadId}` : `chat:${chatId}`;
}

/**
 * Thread id used for session and memory bookkeeping. Two things split a chat into separate
 * conversations: a reply under a scheduled task's report (`sessionThread`, set when the message comes
 * in) and a real topic thread (`omt_…`). Any other quote-reply carries the quoted message id (`om_…`)
 * as its thread and stays in the chat's conversation, so the chosen agent and the context follow the user.
 */
export function sessionThreadId(message: { threadId?: string; sessionThread?: string }): string | undefined {
  if (message.sessionThread) return message.sessionThread;
  return message.threadId?.startsWith('omt_') ? message.threadId : undefined;
}

/**
 * The key of one agent's own session inside a conversation. A conversation has one agent in charge;
 * any other agent can be asked on the side and then keeps a session of its own there, so that it
 * goes on where it left off when asked again.
 */
export function buildSideSessionKey(chatId: string, threadId: string | undefined, agentId: string): string {
  return `${buildSessionKey(chatId, threadId)}:agent:${agentId}`;
}

export function emptySideSession(chatId: string, threadId: string | undefined, agentId: string): SessionRecord {
  return { ...emptySession(chatId, threadId), key: buildSideSessionKey(chatId, threadId, agentId), agent: agentId, sideAgent: agentId };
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

export function resolveCwd(chatDefault: ChatDefault | undefined, globalCwd: string, record?: SessionRecord | null): string {
  return record?.workdir ?? chatDefault?.cwd ?? globalCwd;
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
