import type { AgentAdapter, AgentCapabilities, AgentEvent, AgentExit, AgentFailureKind, AgentTurnRequest } from '../../src/ports/agent.js';

export interface FakeAdapterOptions {
  capabilities?: Partial<AgentCapabilities>;
  probe?: { available: boolean; version?: string; detail?: string };
  defaultModelAliases?: Record<string, string>;
  defaultSummaryModel?: string;
  classify?: (exit: AgentExit) => AgentFailureKind;
  readContextUsage?: AgentAdapter['readContextUsage'];
}

/** A neutral adapter for tests. It records every request it is asked to build an invocation for. */
export function fakeAdapter(id: string, opts: FakeAdapterOptions = {}): AgentAdapter & { requests: AgentTurnRequest[] } {
  const requests: AgentTurnRequest[] = [];
  return {
    id,
    displayName: `Fake ${id}`,
    capabilities: {
      resume: true, imageInput: 'path-in-prompt', sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
      sandboxEnforcement: 'os', isolation: true, listModels: false, readDeny: 'enforced', keepsAddedDirs: false, ...opts.capabilities,
    },
    defaultModelAliases: opts.defaultModelAliases,
    ...(opts.defaultSummaryModel ? { defaultSummaryModel: opts.defaultSummaryModel } : {}),
    requests,
    buildInvocation(req) {
      requests.push(req);
      return { command: `fake-${id}`, args: [], env: req.env, stdin: req.prompt };
    },
    createEventParser: () => ({ push: (): AgentEvent[] => [], finish: (): AgentEvent[] => [] }),
    classifyFailure: opts.classify ?? (() => 'unknown'),
    probe: async () => opts.probe ?? { available: true, version: '1.0.0' },
    ...(opts.readContextUsage ? { readContextUsage: opts.readContextUsage } : {}),
  };
}
