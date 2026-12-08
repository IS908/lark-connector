import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentTurnRunner, type ChatTurnInput } from '../../src/app/agent-turn-runner.js';
import { loadConfig, type AppConfig } from '../../src/config.js';
import type { AgentProcessResult, RunAgentProcessOptions } from '../../src/infra/agents/process-runner.js';
import { AgentRegistry } from '../../src/infra/agents/registry.js';
import { ChatDefaultsStore } from '../../src/infra/store/chat-defaults.js';
import { FileSessionStore } from '../../src/infra/store/session-store.js';
import type { AgentAdapter, AgentEvent, AgentTurnRequest } from '../../src/ports/agent.js';
import { fakeAdapter, type FakeAdapterOptions } from './fake-adapter.js';

export type SpawnFn = (opts: RunAgentProcessOptions) => Promise<AgentProcessResult>;

export function processResult(over: Partial<AgentProcessResult> = {}): AgentProcessResult {
  return { events: [], exitCode: 0, timedOut: false, aborted: false, spawnError: null, stdoutTail: '', stderrTail: '', ...over };
}

export function okRun(sessionId: string, text: string): AgentProcessResult {
  const events: AgentEvent[] = [
    { kind: 'session', sessionId },
    { kind: 'text', text },
    { kind: 'usage', inputTokens: 10, cachedTokens: 2, outputTokens: 3, contextTokens: 13 },
    { kind: 'result', ok: true, text },
  ];
  return processResult({ events });
}

export function failedRun(stderrTail: string, error = 'failed'): AgentProcessResult {
  return processResult({ exitCode: 1, stderrTail, events: [{ kind: 'result', ok: false, error }] });
}

export interface Kit {
  runner: AgentTurnRunner;
  registry: AgentRegistry;
  sessions: FileSessionStore;
  chatDefaults: ChatDefaultsStore;
  config: AppConfig;
  home: string;
  adapters: Record<string, AgentAdapter & { requests: AgentTurnRequest[] }>;
  /** Every spawn call, in order. */
  calls: RunAgentProcessOptions[];
}

export async function makeKit(opts: {
  agents?: Record<string, FakeAdapterOptions>;
  env?: Record<string, string>;
  spawn: SpawnFn;
  chatDefaults?: Record<string, { agent?: string; model?: string; cwd?: string }>;
}): Promise<Kit> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-kit-'));
  const agentSpecs = opts.agents ?? { a: {}, b: {} };
  const ids = Object.keys(agentSpecs);
  const config = loadConfig({ LARK_APP_ID: 'x', LARK_APP_SECRET: 's', LARK_CONNECTOR_HOME: home, LARK_DEFAULT_AGENT: ids[0], ...opts.env }, ids);
  const adapters = Object.fromEntries(ids.map((id) => [id, fakeAdapter(id, agentSpecs[id])]));
  const registry = new AgentRegistry(Object.values(adapters), config);
  await registry.init();
  const sessions = new FileSessionStore(config.sessionsDir);
  if (opts.chatDefaults) fs.writeFileSync(config.chatDefaultsPath, JSON.stringify({ version: 1, chats: opts.chatDefaults }));
  const chatDefaults = new ChatDefaultsStore(config.chatDefaultsPath);
  await chatDefaults.load();
  const calls: RunAgentProcessOptions[] = [];
  const spawn: SpawnFn = (o) => { calls.push(o); return opts.spawn(o); };
  const runner = new AgentTurnRunner({ registry, sessions, chatDefaults, config, spawn, env: { PATH: '/bin', LARK_APP_SECRET: 'never-leak' } });
  return { runner, registry, sessions, chatDefaults, config, home, adapters, calls };
}

export function turn(chatId = 'oc_1', over: Partial<ChatTurnInput> = {}): ChatTurnInput {
  return { chatId, buildPrompt: () => 'hello', imagePaths: [], extraWritableDirs: [], extraReadableDirs: [], env: {}, ...over };
}

export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
