import type {
  AgentAdapter, AgentEvent, AgentEventParser, AgentExit, AgentFailureKind, AgentInvocation, AgentTurnRequest, SandboxLevel,
} from '../../ports/agent.js';
import { asNumber, asObject, asString, clip, failureText, haystack, parseJsonObject, probeCli } from './cli-support.js';

const DEFAULT_COMMAND = 'codex';

const SANDBOX_FLAG: Record<SandboxLevel, string> = {
  'read-only': 'read-only',
  'workspace-write': 'workspace-write',
  'full-access': 'danger-full-access',
};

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
      return [{ kind: 'tool', phase: type === 'item.started' ? 'start' : 'end', name: itemType, summary }];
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
  createEventParser,
  classifyFailure,
  probe: (command) => probeCli(command ?? DEFAULT_COMMAND),
};
