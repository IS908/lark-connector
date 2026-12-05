import fs from 'node:fs';
import path from 'node:path';
import type { AgentAdapter, AgentEvent, AgentExit, AgentTurnRequest } from '../../src/ports/agent.js';

export function req(over: Partial<AgentTurnRequest> = {}): AgentTurnRequest {
  return {
    prompt: 'hello', cwd: '/work', resumeSessionId: null, model: null, sandbox: 'workspace-write',
    imagePaths: [], extraWritableDirs: [], extraReadableDirs: [], inheritUserConfig: false,
    scratchDir: '/scratch', command: null, env: { PATH: '/bin' }, deniedReadPaths: [], ...over,
  };
}

export const fixture = (agent: string, name: string): string =>
  fs.readFileSync(path.resolve('test/fixtures', agent, name), 'utf8');

export const okExit: AgentExit = { code: 0, stderrTail: '', stdoutTail: '' };

/** Feeds a recorded stdout stream through the adapter's parser, as the process runner would. */
export function replay(adapter: AgentAdapter, stdout: string, exit: AgentExit = okExit): AgentEvent[] {
  const parser = adapter.createEventParser(req());
  const events: AgentEvent[] = [];
  for (const line of stdout.split('\n')) {
    if (line.trim()) events.push(...parser.push(line.trim()));
  }
  events.push(...parser.finish(exit));
  return events;
}

export const ofKind = <K extends AgentEvent['kind']>(events: AgentEvent[], kind: K): Extract<AgentEvent, { kind: K }>[] =>
  events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind);
