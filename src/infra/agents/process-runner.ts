import { spawn, type ChildProcess } from 'node:child_process';
import type { AgentEvent, AgentEventParser, AgentInvocation } from '../../ports/agent.js';

const TAIL_BYTES = 16 * 1024;
const MAX_LINE_BYTES = 8 * 1024 * 1024;
const DEFAULT_KILL_GRACE_MS = 5_000;
/** After the agent itself has exited, how long to keep reading output that is still in the pipes. */
const EXIT_DRAIN_MS = 1_000;

/** Every agent child that is currently alive, so that none outlives this process. */
const liveChildren = new Set<ChildProcess>();

export interface AgentProcessResult {
  events: AgentEvent[];
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  spawnError: NodeJS.ErrnoException | null;
  stdoutTail: string;
  stderrTail: string;
}

export interface RunAgentProcessOptions {
  invocation: AgentInvocation;
  cwd: string;
  parser: AgentEventParser;
  timeoutMs: number;
  killGraceMs?: number;
  signal?: AbortSignal;
  onEvent?: (event: AgentEvent) => void;
}

/**
 * Environment for an agent child: the parent's environment without anything of the connector's own,
 * plus the explicitly provided extras.
 *
 * Everything the connector is configured with is named LARK_…: its credentials, and also its data
 * directory, its app, its owner and its work directory. None of it is passed on. A program started
 * inside a turn that reads those names would take itself for the running instance and work on its data.
 */
export function buildChildEnv(parent: NodeJS.ProcessEnv, extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (value === undefined) continue;
    if (key.startsWith('LARK_')) continue;
    env[key] = value;
  }
  return { ...env, ...extra, NO_COLOR: '1' };
}

class Tail {
  private text = '';
  append(chunk: string): void {
    this.text = (this.text + chunk).slice(-TAIL_BYTES);
  }
  get value(): string {
    return this.text;
  }
}

/** Splits a stream into lines, dropping any single line longer than MAX_LINE_BYTES. */
class LineSplitter {
  private pending = '';
  private discarding = false;
  constructor(private readonly onLine: (line: string) => void) {}

  write(chunk: string): void {
    let rest = chunk;
    for (;;) {
      const nl = rest.indexOf('\n');
      if (nl < 0) break;
      const head = rest.slice(0, nl);
      rest = rest.slice(nl + 1);
      if (this.discarding) {
        this.discarding = false;
      } else {
        this.emit(this.pending + head);
      }
      this.pending = '';
    }
    if (this.discarding) return;
    this.pending += rest;
    if (this.pending.length > MAX_LINE_BYTES) {
      this.pending = '';
      this.discarding = true;
    }
  }

  end(): void {
    if (!this.discarding && this.pending) this.emit(this.pending);
    this.pending = '';
  }

  private emit(line: string): void {
    const trimmed = line.trim();
    if (trimmed) this.onLine(trimmed);
  }
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // already gone
    }
  }
}

/**
 * Kills every live agent process group right now. Synchronous, so it can run from a process 'exit' handler.
 * Returns how many were alive.
 */
export function killAllAgentProcesses(): number {
  const children = [...liveChildren];
  for (const child of children) killGroup(child, 'SIGKILL');
  return children.length;
}

/**
 * Runs one agent process to completion. Never throws and never rejects:
 * spawn failures, timeouts and aborts are reported in the result.
 * The child runs in its own process group, without a shell.
 */
export function runAgentProcess(opts: RunAgentProcessOptions): Promise<AgentProcessResult> {
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const events: AgentEvent[] = [];
  const stdoutTail = new Tail();
  const stderrTail = new Tail();
  const emit = (list: AgentEvent[]): void => {
    for (const event of list) {
      events.push(event);
      try {
        opts.onEvent?.(event);
      } catch {
        // a listener must never break the run
      }
    }
  };
  const base = (): Omit<AgentProcessResult, 'exitCode' | 'timedOut' | 'aborted' | 'spawnError'> => ({
    events, stdoutTail: stdoutTail.value, stderrTail: stderrTail.value,
  });

  if (opts.signal?.aborted) {
    return Promise.resolve({ ...base(), exitCode: null, timedOut: false, aborted: true, spawnError: null });
  }

  return new Promise((resolve) => {
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let spawnError: NodeJS.ErrnoException | null = null;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(opts.invocation.command, opts.invocation.args, {
        cwd: opts.cwd,
        env: opts.invocation.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      });
    } catch (err) {
      resolve({ ...base(), exitCode: null, timedOut: false, aborted: false, spawnError: err as NodeJS.ErrnoException });
      return;
    }
    liveChildren.add(child);

    const terminate = (): void => {
      killGroup(child, 'SIGTERM');
      killTimer ??= setTimeout(() => killGroup(child, 'SIGKILL'), killGraceMs);
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    const settle = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      liveChildren.delete(child);
      clearTimeout(timeoutTimer);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (timedOut || aborted) killGroup(child, 'SIGKILL');
      if (!spawnError) {
        splitter.end();
        try {
          emit(opts.parser.finish({ code: exitCode, stderrTail: stderrTail.value, stdoutTail: stdoutTail.value }));
        } catch {
          // a parser bug must not hang the turn
        }
      }
      resolve({ ...base(), exitCode: spawnError ? null : exitCode, timedOut, aborted, spawnError });
    };

    const splitter = new LineSplitter((line) => {
      try {
        emit(opts.parser.push(line));
      } catch {
        // malformed line for this adapter: skip it
      }
    });

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdoutTail.append(chunk);
      splitter.write(chunk);
    });
    child.stderr?.on('data', (chunk: string) => stderrTail.append(chunk));
    child.stdin?.on('error', () => {
      // the child may exit before reading stdin
    });
    child.stdin?.end(opts.invocation.stdin ?? '');

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = err;
      settle(null);
    });
    // 'close' waits for every holder of the stdio pipes. A descendant that outlives the agent (a server it
    // started, a detached helper) would keep the turn open forever, so the agent's own exit is what ends the
    // turn: give buffered output a moment to arrive, then stop listening.
    child.on('exit', (code) => {
      if (!timedOut && !aborted) clearTimeout(timeoutTimer); // it finished in time; this is not a timeout
      drainTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(code);
      }, EXIT_DRAIN_MS);
    });
    child.on('close', (code) => settle(code));

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
  });
}
