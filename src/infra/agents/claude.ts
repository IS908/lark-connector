import path from 'node:path';
import type {
  AgentAdapter, AgentEvent, AgentEventParser, AgentExit, AgentFailureKind, AgentInvocation, AgentTurnRequest, SandboxLevel,
} from '../../ports/agent.js';
import { asNumber, asObject, asString, clip, failureText, haystack, parseJsonObject, probeCli } from './cli-support.js';
import { toolDetail } from './tool-detail.js';

const DEFAULT_COMMAND = 'claude';

const TIER_ARGS: Record<SandboxLevel, string[]> = {
  'read-only': ['--permission-mode', 'dontAsk', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'],
  'workspace-write': ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
  'full-access': ['--permission-mode', 'bypassPermissions'],
};

const isInside = (child: string, parent: string): boolean => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

/**
 * What the CLI itself keeps on disk about every conversation it has had, for all chats and for the user's own
 * sessions: transcripts, prompt history, file backups and session state in its config directory, and each
 * session's temporary files (background command output, scratch files) in one shared temporary directory.
 * Shell commands are kept out of all of it. Measured with 2.1.330: shell commands, here-documents, temporary
 * files, background commands and resuming a session keep working.
 */
function cliState(req: AgentTurnRequest): { denyRead: string[]; allowRead: string[] } {
  const home = req.env.HOME || null;
  const configDir = req.env.CLAUDE_CONFIG_DIR || (home ? path.join(home, '.claude') : null);
  const denyRead: string[] = [];
  const allowRead: string[] = [];
  if (configDir) {
    denyRead.push(configDir);
    // The shell's own start-up snapshot holds no conversation.
    allowRead.push(path.join(configDir, 'shell-snapshots'));
    // A run that was pointed at a directory inside the config directory keeps its own directories.
    const own = [req.cwd, req.scratchDir, ...req.extraWritableDirs, ...req.extraReadableDirs];
    allowRead.push(...new Set(own.filter((dir) => isInside(dir, configDir))));
  }
  if (home) denyRead.push(path.join(home, '.claude.json'));
  // Each session's temporary directory is named after its working directory and starts with "-". The pattern
  // leaves the shared top level usable as the shell's own temporary directory. Patterns need the macOS sandbox.
  const uid = process.getuid?.();
  if (process.platform === 'darwin' && uid !== undefined) denyRead.push(`/private/tmp/claude-${uid}/-*`, `/tmp/claude-${uid}/-*`);
  return { denyRead, allowRead };
}

/**
 * Per-invocation settings.
 * - At the workspace-write tier: an OS-level sandbox for shell commands (writes confined to the working
 *   directories, no unsandboxed retry). Shell commands cannot read the denied paths, except the allowed
 *   directories inside them, and cannot read the CLI's own state about other conversations.
 * - At every tier: deny rules for the file tools (deny rules hold in every mode). A deny rule cannot be lifted
 *   for a subdirectory, so none is written for a denied path with an allowed directory inside it; there the
 *   file tools are held by the working directories, which never include another chat's directory.
 */
function settingsFor(req: AgentTurnRequest): string | null {
  const settings: Record<string, unknown> = {};
  const allowed = req.allowedReadPaths ?? [];
  if (req.sandbox === 'workspace-write') {
    const state = cliState(req);
    const denyRead = [...req.deniedReadPaths, ...state.denyRead];
    const allowRead = [...allowed, ...state.allowRead];
    const filesystem = { ...(denyRead.length ? { denyRead } : {}), ...(allowRead.length ? { allowRead } : {}) };
    settings.sandbox = {
      enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true,
      ...(Object.keys(filesystem).length ? { filesystem } : {}),
    };
  }
  const ruled = req.deniedReadPaths.filter((p) => !allowed.some((dir) => isInside(dir, p)));
  if (ruled.length) {
    // "//" marks an absolute path in permission rules. Both forms: the path itself, and everything under it.
    settings.permissions = { deny: ruled.flatMap((p) => [`Read(/${p})`, `Read(/${p}/**)`]) };
  }
  return Object.keys(settings).length ? JSON.stringify(settings) : null;
}

function buildInvocation(req: AgentTurnRequest): AgentInvocation {
  // Every flag is passed on every turn: a resumed session does not inherit them.
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  if (!req.inheritUserConfig) args.push('--setting-sources', 'project,local', '--strict-mcp-config');
  args.push(...TIER_ARGS[req.sandbox]);
  const settings = settingsFor(req);
  if (settings) args.push('--settings', settings);
  for (const dir of [...req.extraWritableDirs, ...req.extraReadableDirs]) args.push('--add-dir', dir);
  // The CLI's own temporary files (background command output, scratch files) go into this run's scratch
  // directory instead of the directory all sessions share, so they fall under the run's own read boundary.
  const env = { ...req.env, CLAUDE_CODE_TMPDIR: path.join(req.scratchDir, '.agent-tmp') };
  return { command: req.command ?? DEFAULT_COMMAND, args, env, stdin: req.prompt };
}

function createEventParser(): AgentEventParser {
  const toolNames = new Map<string, string>();
  let sawResult = false;
  let sessionModel: string | undefined;
  /** The latest model call of the session itself: calls a sub-agent makes are another conversation. */
  let lastCall: Record<string, unknown> | null = null;
  // One model call: what went in (fresh, written to the cache, read from it) and what came out.
  const callSize = (usage: Record<string, unknown>): number =>
    (asNumber(usage.input_tokens) ?? 0) + (asNumber(usage.cache_creation_input_tokens) ?? 0) + (asNumber(usage.cache_read_input_tokens) ?? 0) + (asNumber(usage.output_tokens) ?? 0);

  const contentBlocks = (event: Record<string, unknown>): Record<string, unknown>[] => {
    const content = asObject(event.message)?.content;
    if (!Array.isArray(content)) return [];
    return content.map(asObject).filter((b): b is Record<string, unknown> => b !== null);
  };

  return {
    push(line: string): AgentEvent[] {
      const event = parseJsonObject(line);
      if (!event) return [];
      const type = asString(event.type);

      if (type === 'system' && event.subtype === 'init') {
        const sessionId = asString(event.session_id);
        sessionModel = asString(event.model);
        return sessionId ? [{ kind: 'session', sessionId, model: sessionModel }] : [];
      }

      if (type === 'assistant') {
        const out: AgentEvent[] = [];
        const callUsage = asObject(asObject(event.message)?.usage);
        if (callUsage && !event.parent_tool_use_id) lastCall = callUsage;
        for (const block of contentBlocks(event)) {
          if (block.type === 'text') {
            const text = asString(block.text);
            if (text) out.push({ kind: 'text', text });
          } else if (block.type === 'tool_use') {
            const name = asString(block.name) ?? 'tool';
            const id = asString(block.id);
            if (id) toolNames.set(id, name);
            const detail = toolDetail(block.input);
            out.push({ kind: 'tool', phase: 'start', name, summary: clip(JSON.stringify(block.input ?? {})), ...(detail ? { detail } : {}) });
          }
        }
        return out;
      }

      if (type === 'user') {
        const out: AgentEvent[] = [];
        for (const block of contentBlocks(event)) {
          if (block.type !== 'tool_result') continue;
          const id = asString(block.tool_use_id);
          out.push({ kind: 'tool', phase: 'end', name: (id && toolNames.get(id)) || 'tool' });
        }
        return out;
      }

      if (type === 'result') {
        sawResult = true;
        const out: AgentEvent[] = [];
        const usage = asObject(event.usage);
        if (usage && event.is_error !== true) {
          const fresh = asNumber(usage.input_tokens) ?? 0;
          const created = asNumber(usage.cache_creation_input_tokens) ?? 0;
          const cached = asNumber(usage.cache_read_input_tokens) ?? 0;
          // The result lists its last model call in full (`iterations`); the calls seen on the way only
          // carry the output count they started with, so they are the second choice.
          const iterations = Array.isArray(usage.iterations) ? usage.iterations.map(asObject).filter((i): i is Record<string, unknown> => i !== null) : [];
          const last = iterations.at(-1) ?? lastCall;
          const window = sessionModel ? asNumber(asObject(asObject(event.modelUsage)?.[sessionModel])?.contextWindow) : undefined;
          out.push({
            kind: 'usage', inputTokens: fresh + created + cached, cachedTokens: cached, outputTokens: asNumber(usage.output_tokens),
            ...(last ? { contextTokens: callSize(last) } : {}),
            ...(window ? { contextWindow: window } : {}),
          });
        }
        if (event.is_error === true) {
          const errors = Array.isArray(event.errors) ? event.errors.filter((e): e is string => typeof e === 'string').join(' | ') : '';
          out.push({ kind: 'result', ok: false, error: clip(asString(event.result) || errors || asString(event.subtype) || 'error', 500) });
        } else {
          out.push({ kind: 'result', ok: true, text: asString(event.result) ?? '' });
        }
        return out;
      }

      return [];
    },

    finish(exit: AgentExit): AgentEvent[] {
      if (sawResult) return []; // the stream already carried the outcome
      return [{ kind: 'result', ok: false, error: failureText(exit) }];
    },
  };
}

function classifyFailure(exit: AgentExit): AgentFailureKind {
  const text = haystack(exit);
  if (/No conversation found with session ID/i.test(text)) return 'resume-invalid';
  if (/invalid api key|\/login|oauth|\b401\b|authentication_error/i.test(text)) return 'auth';
  if (/\b429\b|rate limit/i.test(text)) return 'rate-limit';
  return 'unknown';
}

export const claudeAdapter: AgentAdapter = {
  id: 'claude',
  displayName: 'Claude',
  // An alias the CLI keeps pointing at its current small model.
  defaultSummaryModel: 'haiku',
  capabilities: {
    resume: true,
    imageInput: 'path-in-prompt',
    sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'os',
    isolation: true,
    listModels: false,
    // Measured on 2.1.330: at read-only and workspace-write the file tool and shell reads (including through a helper
    // script) were refused. At full-access there is no sandbox around the shell and a helper script read the file;
    // the registry therefore reports no read protection at that tier.
    readDeny: 'enforced',
    keepsAddedDirs: false,
  },
  buildInvocation,
  createEventParser,
  classifyFailure,
  probe: (command) => probeCli(command ?? DEFAULT_COMMAND),
};
