// Ported from codex-lark-plugin v2.22.0: src/codex-exec-action-channel.ts (mechanism kept, names made agent-neutral)
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * File side channel through which an agent asks the channel core to do something in the chat
 * (send a file, an image, ...). The agent appends one JSON line to a per-turn file; the core
 * validates it after the agent exits. Works with any agent that can write a file — no MCP needed.
 */
export interface ActionType {
  type: string;
  /** One line shown to the agent: a JSON example of the action, optionally followed by a note. */
  usage: string;
  /** The action only makes sense in a chat (it sends there, or reports there later): a comment thread in a document does not get it. */
  chatOnly?: boolean;
  /** The action belongs to the agent a conversation is with (a task keeps running on it): an agent asked on the side does not get it. */
  conversationAgentOnly?: boolean;
}

export interface ActionChannel {
  dir: string;
  filePath: string;
  token: string;
  /**
   * Shared by the turns of the conversation and at the same path on every turn, for an agent that keeps
   * the directories it was given. Equal to `dir` when the channel was created without a conversation.
   */
  conversationDir: string;
  /** Environment for the agent child: where the file is and the per-turn token. */
  env: Record<string, string>;
  promptInstructions: string;
  allowedTypes: string[];
  cleanup(): Promise<void>;
}

export type ParsedAction = { type: string; [key: string]: unknown };

export interface ReadActionsResult {
  actions: ParsedAction[];
  rejected: { reason: string }[];
}

/** Where an action runs. Every identity field comes from the authenticated chat event, never from the agent. */
export interface ActionContext {
  chatId: string;
  threadId?: string;
  /** The conversation the turn belongs to when that is not the chat's own; see `sessionThreadId`. */
  sessionThread?: string;
  /** The inbound message this turn answers. */
  replyTo: string;
  senderId: string;
  /** Working directory of the turn; relative paths in actions resolve against it. */
  cwd: string;
  /** Images that arrived with the inbound message. */
  currentImagePaths: string[];
  /** 'p2p' for a direct chat, 'group' otherwise. Absent when not known; treated as a group. */
  chatType?: string;
  /** The turn's own directories: work directory, per-turn directory, any other directory its agent was given, the chat's attachments. Absent means only `cwd`. */
  ownDirs?: string[];
}

export interface ActionResult {
  ok: boolean;
  /** For the log when it worked; shown to the user when it did not. */
  message: string;
  /** Text the connector posts to the chat when the action worked: a confirmation, or what the action was asked to show. */
  notice?: string;
}

export interface ActionHandler extends ActionType {
  handle(action: ParsedAction, ctx: ActionContext): Promise<ActionResult>;
}

export const MAX_ACTIONS_PER_TURN = 5;
const MAX_FILE_BYTES = 1024 * 1024;
const ENVELOPE_KEYS = ['actions', 'token', 'type', 'version'];
/** Identity is derived from the authenticated chat event, never from what an agent writes. */
const IDENTITY_FIELDS = new Set(['chat_id', 'open_id', 'user_id', 'union_id', 'caller', 'created_by', 'sender_id']);
export const DEFAULT_STALE_TURN_MS = 12 * 60 * 60 * 1000;

function instructions(types: ActionType[]): string {
  return [
    '[Chat actions]',
    'Besides your text reply, you can ask the connector to act in the chat by appending ONE line of JSON to the file whose path is in the environment variable LARK_ACTIONS_FILE.',
    'Append the line with a shell command or your file-writing tool. The line must have exactly these four keys:',
    '{"version":1,"token":"<value of the environment variable LARK_ACTIONS_TOKEN>","type":"lark_action_request","actions":[ ... ]}',
    'Available actions:',
    ...types.map((t) => `- ${t.usage}`),
    `Rules: at most ${MAX_ACTIONS_PER_TURN} actions per turn; use absolute paths; never include chat, user or sender ids (the connector derives them itself); actions run after you finish, so mention in your reply what you asked for.`,
  ].join('\n');
}

/** Prefix of the directory the turns of one conversation share. */
const CONVERSATION_PREFIX = 'c-';

/**
 * Creates the directory of one turn and the file through which the agent asks for actions.
 *
 * With a `conversation` (the session key), the turn's directory is created inside a directory that
 * all turns of that conversation share and that is at the same path on every turn. That parent is for
 * agent CLIs that keep every directory they were given for the rest of the conversation and refuse
 * to run commands once one of them no longer exists: a directory that disappears after each turn
 * would break every later turn. Other agents are given the turn's own directory.
 */
export async function createActionChannel(turnsDir: string, types: ActionType[], conversation?: string): Promise<ActionChannel> {
  await fs.mkdir(turnsDir, { recursive: true, mode: 0o700 });
  // Named by a digest: the same path for the same conversation every time, without spelling out the chat.
  const parent = conversation
    ? path.join(turnsDir, `${CONVERSATION_PREFIX}${createHash('sha256').update(conversation).digest('hex').slice(0, 24)}`)
    : turnsDir;
  if (conversation) {
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    await fs.chmod(parent, 0o700);
  }
  let dir: string;
  try {
    dir = await fs.mkdtemp(path.join(parent, 'turn-'));
  } catch (err) {
    // The sweep may remove an idle conversation directory between the two steps: make it again, once.
    if (!conversation || (err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    await fs.mkdir(parent, { recursive: true, mode: 0o700 });
    dir = await fs.mkdtemp(path.join(parent, 'turn-'));
  }
  await fs.chmod(dir, 0o700);
  const filePath = path.join(dir, 'actions.jsonl');
  await fs.writeFile(filePath, '', { mode: 0o600 });
  const token = randomUUID();
  return {
    dir,
    conversationDir: conversation ? parent : dir,
    filePath,
    token,
    env: { LARK_ACTIONS_FILE: filePath, LARK_ACTIONS_TOKEN: token },
    promptInstructions: instructions(types),
    allowedTypes: types.map((t) => t.type),
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

function sameToken(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function hasIdentityField(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((v) => hasIdentityField(v, depth + 1));
  return Object.entries(value).some(([key, v]) => IDENTITY_FIELDS.has(key) || hasIdentityField(v, depth + 1));
}

/** Reads and validates what the agent wrote. Never throws: anything unacceptable ends up in `rejected`. */
export async function readActions(channel: ActionChannel): Promise<ReadActionsResult> {
  const result: ReadActionsResult = { actions: [], rejected: [] };
  let text: string;
  try {
    // The agent controls this path. It must be a plain file: a symlink could point anywhere, and a FIFO
    // would block the read forever.
    const stat = await fs.lstat(channel.filePath);
    if (!stat.isFile()) {
      result.rejected.push({ reason: 'actions path is not a regular file' });
      return result;
    }
    if (stat.size > MAX_FILE_BYTES) {
      result.rejected.push({ reason: 'actions file is too large' });
      return result;
    }
    const handle = await fs.open(channel.filePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      text = await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') result.rejected.push({ reason: 'actions file could not be read' });
    return result;
  }

  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let envelope: unknown;
    try {
      envelope = JSON.parse(line);
    } catch {
      result.rejected.push({ reason: 'line is not valid JSON' });
      continue;
    }
    if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
      result.rejected.push({ reason: 'line is not a JSON object' });
      continue;
    }
    const env = envelope as Record<string, unknown>;
    if (Object.keys(env).sort().join(',') !== ENVELOPE_KEYS.join(',')) {
      result.rejected.push({ reason: 'envelope must have exactly the keys version, token, type, actions' });
      continue;
    }
    if (env.version !== 1 || env.type !== 'lark_action_request' || !Array.isArray(env.actions)) {
      result.rejected.push({ reason: 'unsupported envelope version, type or actions' });
      continue;
    }
    if (!sameToken(env.token, channel.token)) {
      result.rejected.push({ reason: 'token does not match this turn' });
      continue;
    }

    for (const action of env.actions) {
      if (!action || typeof action !== 'object' || Array.isArray(action) || typeof (action as ParsedAction).type !== 'string') {
        result.rejected.push({ reason: 'action must be an object with a string "type"' });
      } else if (!channel.allowedTypes.includes((action as ParsedAction).type)) {
        result.rejected.push({ reason: `action type "${(action as ParsedAction).type}" is not available in this turn` });
      } else if (hasIdentityField(action)) {
        result.rejected.push({ reason: 'action carries an identity field; identity is derived by the connector' });
      } else if (result.actions.length >= MAX_ACTIONS_PER_TURN) {
        result.rejected.push({ reason: `at most ${MAX_ACTIONS_PER_TURN} actions per turn` });
      } else {
        result.actions.push(action as ParsedAction);
      }
    }
  }
  return result;
}

/** Removes turn directories left behind by crashed or killed turns. Returns how many were removed. */
/** Real directories named `prefix…` directly inside `dir` that have not changed for `maxAgeMs`: removed, with their contents. */
async function removeStaleDirs(dir: string, maxAgeMs: number, prefix: string): Promise<number> {
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  let removed = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const entry = path.join(dir, name);
    try {
      // lstat: a link is never followed, so nothing outside is ever removed through one.
      const stat = await fs.lstat(entry);
      if (!stat.isDirectory() || Date.now() - stat.mtimeMs < maxAgeMs) continue;
      await fs.rm(entry, { recursive: true, force: true });
      removed++;
    } catch {
      // raced with a turn finishing; nothing to do
    }
  }
  return removed;
}

const CONVERSATION_DIR_NAME = /^c-[0-9a-f]{24}$/;

/**
 * Removes what crashed turns left behind: stale `prefix…` directories directly in `turnsDir`, and — for
 * turn directories — the stale ones inside each conversation directory, plus conversation directories
 * that are empty and have been for `maxAgeMs` (the next turn of that conversation makes its own again).
 * It only looks at the two levels the connector itself creates and never follows a link: an agent can
 * write inside a conversation directory.
 */
export async function sweepStaleTurns(turnsDir: string, maxAgeMs: number = DEFAULT_STALE_TURN_MS, prefix: string = 'turn-'): Promise<number> {
  let removed = await removeStaleDirs(turnsDir, maxAgeMs, prefix);
  if (prefix !== 'turn-') return removed;
  const names = await fs.readdir(turnsDir).catch(() => [] as string[]);
  for (const name of names) {
    if (!CONVERSATION_DIR_NAME.test(name)) continue;
    const dir = path.join(turnsDir, name);
    try {
      if (!(await fs.lstat(dir)).isDirectory()) continue;
      removed += await removeStaleDirs(dir, maxAgeMs, prefix);
      const stat = await fs.lstat(dir);
      if (Date.now() - stat.mtimeMs >= maxAgeMs && (await fs.readdir(dir)).length === 0) {
        await fs.rmdir(dir);
        removed++;
      }
    } catch {
      // raced with a turn being set up or finishing; nothing to do
    }
  }
  return removed;
}
