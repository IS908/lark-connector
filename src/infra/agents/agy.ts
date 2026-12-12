import type {
  AgentAdapter, AgentEvent, AgentEventParser, AgentExit, AgentFailureKind, AgentInvocation, AgentModelInfo, AgentTurnRequest, SandboxLevel,
} from '../../ports/agent.js';
import { asNumber, asObject, asString, clip, failureText, haystack, parseJsonObject, probeCli, runCli } from './cli-support.js';
import { toolDetail } from './tool-detail.js';

const DEFAULT_COMMAND = 'agy';
const MAX_PROMPT_BYTES = 256 * 1024;

/**
 * Tier flags. Measured on agy 1.5.24:
 * - plan mode auto-denies shell commands in print mode; the deny rule makes that explicit.
 * - `--sandbox` blocks writes outside the working directory, but the agent can retry with its own
 *   bypass parameter, so this tier is not a hard boundary (capabilities.sandboxEnforcement = 'rules').
 */
const TIER_ARGS: Record<SandboxLevel, string[]> = {
  'read-only': ['--mode', 'plan', '--settings', JSON.stringify({ permissions: { deny: ['command(*)'] } })],
  'workspace-write': ['--sandbox'],
  'full-access': ['--dangerously-skip-permissions'],
};

function buildInvocation(req: AgentTurnRequest): AgentInvocation {
  if (Buffer.byteLength(req.prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new Error('Prompt is larger than 256 KB, which this agent cannot take as a command-line argument.');
  }
  // The prompt is a single argv entry; no shell is involved.
  const args = ['-p', req.prompt, '--output-format', 'stream-json'];
  if (req.resumeSessionId) args.push('--conversation', req.resumeSessionId);
  if (req.model) args.push('--model', req.model);
  args.push(...TIER_ARGS[req.sandbox]);
  // Measured on 1.5.25: with added directories the CLI runs shell commands in one of them instead of the
  // working directory, and it keeps them for the rest of the conversation, failing every later command
  // once one is gone. At full access nothing has to be added: the agent can reach those paths anyway.
  if (req.sandbox !== 'full-access') {
    for (const dir of [...req.extraWritableDirs, ...req.extraReadableDirs]) args.push('--add-dir', dir);
  }
  return { command: req.command ?? DEFAULT_COMMAND, args, env: req.env, stdin: null };
}

function createEventParser(): AgentEventParser {
  const stepText = new Map<number, string>();
  let sawResult = false;
  /** The usage of the latest model call: the result only has the sum over all of them. */
  let lastCall: Record<string, unknown> | null = null;

  return {
    push(line: string): AgentEvent[] {
      const event = parseJsonObject(line);
      if (!event) return [];
      const kind = asString(event.event);

      if (kind === 'init') {
        const sessionId = asString(event.conversation_id);
        return sessionId ? [{ kind: 'session', sessionId, model: asString(asObject(event.init)?.model) }] : [];
      }

      if (kind === 'step_update') {
        const step = asObject(event.step_update);
        if (!step) return [];
        const stepUsage = asObject(step.usage);
        if (stepUsage) lastCall = stepUsage;
        const index = asNumber(step.step_index) ?? -1;
        const state = asString(step.state);
        const stepType = asString(step.step_type);

        if (stepType === 'agent_response') {
          const delta = asString(step.text_delta);
          if (delta) stepText.set(index, (stepText.get(index) ?? '') + delta);
          if (state !== 'DONE') return [];
          const text = (stepText.get(index) ?? '').trimEnd();
          stepText.delete(index);
          return text ? [{ kind: 'text', text }] : [];
        }
        if (stepType === 'tool') {
          const name = asString(step.tool_name) ?? 'tool';
          if (state === 'ACTIVE') {
            const parameters = asObject(step.tool_info)?.parameters;
            const detail = toolDetail(parameters);
            return [{ kind: 'tool', phase: 'start', name, summary: clip(JSON.stringify(parameters ?? {})), ...(detail ? { detail } : {}) }];
          }
          if (state === 'DONE') return [{ kind: 'tool', phase: 'end', name }];
        }
        return [];
      }

      if (kind === 'result') {
        const result = asObject(event.result);
        if (!result) return [];
        sawResult = true;
        if (result.status !== 'SUCCESS') {
          return [{ kind: 'result', ok: false, error: clip(asString(result.error) || asString(result.status) || 'error', 500) }];
        }
        const out: AgentEvent[] = [];
        const usage = asObject(result.usage);
        if (usage) {
          const cached = asNumber(usage.cache_read_tokens) ?? 0;
          // `input_tokens` leaves out what was read from the cache, here and in each step.
          const context = lastCall
            ? (asNumber(lastCall.input_tokens) ?? 0) + (asNumber(lastCall.cache_read_tokens) ?? 0) + (asNumber(lastCall.output_tokens) ?? 0)
            : undefined;
          out.push({
            kind: 'usage', inputTokens: (asNumber(usage.input_tokens) ?? 0) + cached, cachedTokens: cached, outputTokens: asNumber(usage.output_tokens),
            ...(context === undefined ? {} : { contextTokens: context }),
          });
        }
        out.push({ kind: 'result', ok: true, text: (asString(result.response) ?? '').trimEnd() });
        return out;
      }

      return [];
    },

    finish(exit: AgentExit): AgentEvent[] {
      if (sawResult) return [];
      return [{ kind: 'result', ok: false, error: failureText(exit) }];
    },
  };
}

function classifyFailure(exit: AgentExit): AgentFailureKind {
  const text = haystack(exit);
  if (/conversation\s+\\?"?[0-9a-f-]{8,}\\?"?\s+not found/i.test(text)) return 'resume-invalid';
  if (/unauthenticated|\blogin\b|\b401\b|not authenticated/i.test(text)) return 'auth';
  if (/\b429\b|quota|rate limit/i.test(text)) return 'rate-limit';
  return 'unknown';
}

/** `agy models` prints `id<TAB>label` rows after a status line. */
export function parseModelList(stdout: string): AgentModelInfo[] {
  return stdout.split('\n').flatMap((line) => {
    const [id, label] = line.split('\t').map((part) => part.trim());
    return id && label ? [{ id, label }] : [];
  });
}

export const agyAdapter: AgentAdapter = {
  id: 'agy',
  displayName: 'Antigravity',
  capabilities: {
    resume: true,
    imageInput: 'path-in-prompt',
    sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'rules',
    isolation: false,
    listModels: true,
    // Measured on 1.5.24: the file tool reads outside the work directory even with --sandbox, and deny rules for it had no effect.
    readDeny: 'none',
    keepsAddedDirs: true,
  },
  defaultModelAliases: { neon: 'gemini-4-neon-high' },
  buildInvocation,
  createEventParser,
  classifyFailure,
  probe: (command) => probeCli(command ?? DEFAULT_COMMAND),
  listModels: async (command) => parseModelList(await runCli(command ?? DEFAULT_COMMAND, ['models'])),
};
