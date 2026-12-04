import { execFile } from 'node:child_process';
import type { AgentExit, AgentProbeResult } from '../../ports/agent.js';
import { buildChildEnv } from './process-runner.js';

/** Helper CLI calls get the same scrubbed environment as agent turns: no channel credentials. */
const helperEnv = (): Record<string, string> => buildChildEnv(process.env, {});

/** Runs `<command> --version` (or the given args) with a short timeout. Never throws. */
export function probeCli(command: string, args: string[] = ['--version'], timeoutMs = 5_000): Promise<AgentProbeResult> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, encoding: 'utf8', env: helperEnv() }, (err, stdout, stderr) => {
      if (err) {
        const code = (err as NodeJS.ErrnoException).code;
        resolve({ available: false, detail: code === 'ENOENT' ? `command not found: ${command}` : firstLine(stderr) || err.message });
        return;
      }
      resolve({ available: true, version: firstLine(stdout) || firstLine(stderr) });
    });
  });
}

/** Runs a short CLI command and returns stdout, or throws with a one-line reason. */
export function runCli(command: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, env: helperEnv() }, (err, stdout, stderr) => {
      if (err) reject(new Error(firstLine(stderr) || err.message));
      else resolve(stdout);
    });
  });
}

export function firstLine(text: string): string {
  return text.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
}

export function parseJsonObject(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export const asObject = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const asString = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
export const asNumber = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);

export function clip(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

/** Short, single-line failure reason taken from the end of stderr (or stdout). */
export function failureText(exit: AgentExit): string {
  const lines = (exit.stderrTail.trim() || exit.stdoutTail.trim()).split('\n').map((l) => l.trim()).filter(Boolean);
  const tail = lines.slice(-3).join(' | ');
  return clip(tail || `exit code ${exit.code ?? 'unknown'}`, 500);
}

/**
 * Text to classify a failure from: what the CLI wrote to stderr and the error its own result event carried.
 * Never the raw stdout — that contains model and tool output, where words like "401" or "login" mean nothing.
 */
export const haystack = (exit: AgentExit): string => `${exit.stderrTail}\n${exit.resultError ?? ''}`;
