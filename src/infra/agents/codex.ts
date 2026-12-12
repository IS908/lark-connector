import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentAdapter, AgentEvent, AgentEventParser, AgentExit, AgentFailureKind, AgentInvocation, AgentTurnRequest, SandboxLevel,
} from '../../ports/agent.js';
import { asNumber, asObject, asString, clip, failureText, haystack, parseJsonObject, probeCli } from './cli-support.js';
import { clipDetail, toolDetail } from './tool-detail.js';

const DEFAULT_COMMAND = 'codex';

const SANDBOX_FLAG: Record<SandboxLevel, string> = {
  'read-only': 'read-only',
  'workspace-write': 'workspace-write',
  'full-access': 'danger-full-access',
};

/** How much of the end of a session file is read: the last model call is recorded close to the end. */
const SESSION_TAIL_BYTES = 256 * 1024;
/** Where each session's file was found, so a long conversation is not searched for on every turn. */
const sessionFiles = new Map<string, string>();

/** `<codex home>/sessions/<year>/<month>/<day>/rollout-<time>-<session id>.jsonl`, newest day first. */
async function findSessionFile(sessionsDir: string, sessionId: string): Promise<string | null> {
  const key = `${sessionsDir}\n${sessionId}`;
  const known = sessionFiles.get(key);
  if (known) return known;
  const newestFirst = async (dir: string): Promise<string[]> => (await fs.readdir(dir).catch(() => [] as string[])).sort().reverse();
  for (const year of await newestFirst(sessionsDir)) {
    for (const month of await newestFirst(path.join(sessionsDir, year))) {
      for (const day of await newestFirst(path.join(sessionsDir, year, month))) {
        const dir = path.join(sessionsDir, year, month, day);
        const name = (await newestFirst(dir)).find((f) => f.endsWith(`-${sessionId}.jsonl`));
        if (!name) continue;
        if (sessionFiles.size >= 500) sessionFiles.clear();
        sessionFiles.set(key, path.join(dir, name));
        return path.join(dir, name);
      }
    }
  }
  return null;
}

/**
 * Measured on 0.170.0: `exec --json` reports only the running total of the whole session, which counts
 * the conversation once per model call. What the conversation holds — the size of the last call — and
 * the model's window are only in the session's own file, as `token_count` records. That file is the
 * CLI's private format: anything unexpected in it gives null, and the number is then simply not shown.
 */
async function readContextUsage(sessionId: string, req: AgentTurnRequest): Promise<{ contextTokens: number; contextWindow?: number } | null> {
  if (!/^[0-9a-f][0-9a-f-]{7,63}$/i.test(sessionId)) return null;
  const home = req.env.CODEX_HOME || path.join(req.env.HOME || os.homedir(), '.codex');
  const file = await findSessionFile(path.join(home, 'sessions'), sessionId);
  if (!file) return null;
  let tail: string;
  try {
    const handle = await fs.open(file, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.min(size, SESSION_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, size - length);
      tail = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes('"token_count"')) continue;
    const payload = asObject(parseJsonObject(lines[i])?.payload);
    if (payload?.type !== 'token_count') continue;
    const info = asObject(payload.info);
    const last = asObject(info?.last_token_usage);
    if (!last) continue;
    // `input_tokens` includes what was read from the cache.
    const size = asNumber(last.total_tokens) ?? ((asNumber(last.input_tokens) ?? 0) + (asNumber(last.output_tokens) ?? 0));
    if (!size) return null;
    const window = asNumber(info?.model_context_window);
    return { contextTokens: size, ...(window ? { contextWindow: window } : {}) };
  }
  return null;
}

/** Item types that are part of the model's own output rather than a tool call. */
const NON_TOOL_ITEMS = new Set(['agent_message', 'reasoning', 'error', 'todo_list']);

function buildInvocation(req: AgentTurnRequest): AgentInvocation {
  const args = ['exec', '--json', '--color', 'never', '--skip-git-repo-check'];
  if (!req.inheritUserConfig) args.push('--ignore-user-config');
  args.push('--sandbox', SANDBOX_FLAG[req.sandbox]);
  if (req.model) args.push('-m', req.model);
  for (const dir of req.extraWritableDirs) args.push('--add-dir', dir);
  for (const image of req.imagePaths) args.push('--image', image);
  // Flags must precede the resume subcommand; the prompt is always read from stdin ("-").
  if (req.resumeSessionId) args.push('resume', req.resumeSessionId);
  args.push('-');
  return { command: req.command ?? DEFAULT_COMMAND, args, env: req.env, stdin: req.prompt };
}

function createEventParser(): AgentEventParser {
  let lastText: string | undefined;
  let streamError: string | undefined;

  return {
    push(line: string): AgentEvent[] {
      const event = parseJsonObject(line);
      if (!event) return [];
      const type = asString(event.type);
      const item = asObject(event.item);

      if (type === 'thread.started') {
        const sessionId = asString(event.thread_id);
        return sessionId ? [{ kind: 'session', sessionId }] : [];
      }
      if (type === 'turn.completed') {
        const usage = asObject(event.usage);
        return usage
          ? [{ kind: 'usage', inputTokens: asNumber(usage.input_tokens), cachedTokens: asNumber(usage.cached_input_tokens), outputTokens: asNumber(usage.output_tokens) }]
          : [];
      }
      if (type === 'error' || type === 'turn.failed') {
        streamError = asString(event.message) ?? asString(asObject(event.error)?.message) ?? streamError;
        return [];
      }
      if (!item || (type !== 'item.started' && type !== 'item.completed')) return [];

      const itemType = asString(item.type);
      if (!itemType) return [];
      if (itemType === 'agent_message') {
        const text = asString(item.text);
        if (type !== 'item.completed' || text === undefined) return [];
        lastText = text;
        return [{ kind: 'text', text }];
      }
      if (NON_TOOL_ITEMS.has(itemType)) return [];
      const summary = clip(asString(item.command) ?? asString(item.query) ?? JSON.stringify(item));
      const detail = type === 'item.started' ? itemDetail(item) : undefined;
      const isCommand = asString(item.command) !== undefined;
      return [{
        kind: 'tool', phase: type === 'item.started' ? 'start' : 'end', name: itemType, summary,
        ...(detail ? { detail, ...(isCommand ? { detailKind: 'command' as const } : {}) } : {}),
      }];
    },

    finish(exit: AgentExit): AgentEvent[] {
      if (exit.code === 0) return [{ kind: 'result', ok: true, text: lastText ?? '' }];
      return [{ kind: 'result', ok: false, error: streamError ?? failureText(exit) }];
    },
  };
}

function classifyFailure(exit: AgentExit): AgentFailureKind {
  const text = haystack(exit);
  if (/no rollout found/i.test(text)) return 'resume-invalid';
  if (/\b401\b|unauthorized|not logged in|codex login/i.test(text)) return 'auth';
  if (/\b429\b|rate limit/i.test(text)) return 'rate-limit';
  return 'unknown';
}

/** The shell the CLI runs a command through: `/bin/zsh -lc '…'`. What is inside is the command. */
const SHELL_WRAPPER = /^(?:\S*\/)?(?:zsh|bash|sh)\s+-l?c\s+(['"])([\s\S]*)\1$/;

/** What an item is about, in one field: its command, its query, the files it changes, the tool it calls. */
function itemDetail(item: Record<string, unknown>): string | undefined {
  const command = asString(item.command);
  // Looked at only as far as it could be shown: the CLI passes on commands of any length.
  if (command) return clipDetail(SHELL_WRAPPER.exec(command.slice(0, 8000).trim())?.[2] ?? command);
  const query = asString(item.query);
  if (query) return clipDetail(query);
  if (Array.isArray(item.changes)) {
    const paths = item.changes.slice(0, 20).map((change) => asString(asObject(change)?.path)).filter((p): p is string => Boolean(p));
    if (paths.length) return clipDetail(paths.join(' '));
  }
  // A call to an external tool is named, its arguments are not shown: nothing says which of them may be seen.
  const tool = [asString(item.server), asString(item.tool)].filter(Boolean).join(' ');
  return (tool && clipDetail(tool)) || toolDetail(item);
}

export const codexAdapter: AgentAdapter = {
  id: 'codex',
  displayName: 'Codex',
  capabilities: {
    resume: true,
    imageInput: 'flag',
    sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'os',
    isolation: true,
    listModels: false,
    // Measured on 0.170.0: a workspace-write run reads files anywhere, and there is no flag to deny paths.
    readDeny: 'none',
    keepsAddedDirs: false,
  },
  buildInvocation,
  readContextUsage,
  createEventParser,
  classifyFailure,
  probe: (command) => probeCli(command ?? DEFAULT_COMMAND),
};
