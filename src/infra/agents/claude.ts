import type {
  AgentAdapter, AgentEvent, AgentEventParser, AgentExit, AgentFailureKind, AgentInvocation, AgentTurnRequest, SandboxLevel,
} from '../../ports/agent.js';
import { asNumber, asObject, asString, clip, failureText, haystack, parseJsonObject, probeCli } from './cli-support.js';

const DEFAULT_COMMAND = 'claude';

/** OS-level sandbox for shell commands: writes are confined to the working directories, no unsandboxed retry. */
const SANDBOX_SETTINGS = JSON.stringify({ sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true } });

const TIER_ARGS: Record<SandboxLevel, string[]> = {
  'read-only': ['--permission-mode', 'dontAsk', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'],
  'workspace-write': ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash', '--settings', SANDBOX_SETTINGS],
  'full-access': ['--permission-mode', 'bypassPermissions'],
};

function buildInvocation(req: AgentTurnRequest): AgentInvocation {
  // Every flag is passed on every turn: a resumed session does not inherit them.
  const args = ['-p', '--output-format', 'stream-json', '--verbose'];
  if (req.resumeSessionId) args.push('--resume', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  if (!req.inheritUserConfig) args.push('--setting-sources', 'project,local', '--strict-mcp-config');
  args.push(...TIER_ARGS[req.sandbox]);
  for (const dir of [...req.extraWritableDirs, ...req.extraReadableDirs]) args.push('--add-dir', dir);
  return { command: req.command ?? DEFAULT_COMMAND, args, env: req.env, stdin: req.prompt };
}

function createEventParser(): AgentEventParser {
  const toolNames = new Map<string, string>();
  let sawResult = false;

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
        return sessionId ? [{ kind: 'session', sessionId, model: asString(event.model) }] : [];
      }

      if (type === 'assistant') {
        const out: AgentEvent[] = [];
        for (const block of contentBlocks(event)) {
          if (block.type === 'text') {
            const text = asString(block.text);
            if (text) out.push({ kind: 'text', text });
          } else if (block.type === 'tool_use') {
            const name = asString(block.name) ?? 'tool';
            const id = asString(block.id);
            if (id) toolNames.set(id, name);
            out.push({ kind: 'tool', phase: 'start', name, summary: clip(JSON.stringify(block.input ?? {})) });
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
          out.push({ kind: 'usage', inputTokens: fresh + created + cached, cachedTokens: cached, outputTokens: asNumber(usage.output_tokens) });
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
  capabilities: {
    resume: true,
    imageInput: 'path-in-prompt',
    sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'os',
    isolation: true,
    listModels: false,
  },
  buildInvocation,
  createEventParser,
  classifyFailure,
  probe: (command) => probeCli(command ?? DEFAULT_COMMAND),
};
