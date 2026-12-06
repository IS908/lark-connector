import type { AgentSettings, AppConfig } from '../../config.js';
import { isSafeModelName } from '../../domain/model-name.js';
import type { AgentAdapter, SandboxLevel } from '../../ports/agent.js';
import { agyAdapter } from './agy.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';

export interface AgentStatus {
  id: string;
  displayName: string;
  available: boolean;
  /** Why the agent is disabled, when it is. */
  reason?: string;
  version?: string;
  sandbox: SandboxLevel;
  sandboxEnforcement: 'os' | 'rules';
  /** True when the agent runs without the user's global configuration. */
  isolated: boolean;
  /** Whether the agent is kept from reading the connector's own files. */
  readDeny: 'enforced' | 'none';
}

const DEFAULT_SETTINGS: AgentSettings = {
  enabled: true, command: null, model: null, summaryModel: null, modelAliases: {}, sandbox: null, inheritUserConfig: false, maxConcurrent: null,
};

/**
 * The set of agent adapters known to this instance, with their availability.
 * One agent being unavailable never affects the others.
 */
export class AgentRegistry {
  private readonly adapters = new Map<string, AgentAdapter>();
  private readonly statusById = new Map<string, AgentStatus>();

  constructor(adapters: AgentAdapter[], private readonly config: Pick<AppConfig, 'agents' | 'agentSandbox'>) {
    for (const adapter of adapters) {
      this.adapters.set(adapter.id, adapter);
      this.statusById.set(adapter.id, this.baseStatus(adapter, false, 'not probed yet'));
    }
  }

  /** The only place that names concrete adapters. Must match BUILTIN_AGENT_IDS. */
  static builtin(): AgentAdapter[] {
    return [codexAdapter, claudeAdapter, agyAdapter];
  }

  ids(): string[] {
    return [...this.adapters.keys()];
  }

  get(id: string): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  settings(id: string): AgentSettings {
    return this.config.agents[id] ?? DEFAULT_SETTINGS;
  }

  effectiveSandbox(id: string): SandboxLevel {
    return this.settings(id).sandbox ?? this.config.agentSandbox;
  }

  status(id: string): AgentStatus | undefined {
    return this.statusById.get(id);
  }

  statuses(): AgentStatus[] {
    return [...this.statusById.values()];
  }

  /** Probes every adapter in parallel and records which ones can be used. */
  async init(): Promise<void> {
    await Promise.all([...this.adapters.values()].map(async (adapter) => {
      this.statusById.set(adapter.id, await this.evaluate(adapter));
    }));
  }

  /**
   * Model name → model id. Configured aliases win over the adapter's built-in ones;
   * anything else is passed through verbatim. No name means the configured default.
   */
  resolveModel(id: string, name: string | null): string | null {
    const settings = this.settings(id);
    const typed = name?.trim();
    // A name that could be read as a CLI option, or is otherwise unsafe, is dropped in favour of the default.
    const requested = typed && isSafeModelName(typed) ? typed : settings.model;
    if (!requested) return null;
    const builtin = this.adapters.get(id)?.defaultModelAliases ?? {};
    const resolved = Object.hasOwn(settings.modelAliases, requested) ? settings.modelAliases[requested]
      : Object.hasOwn(builtin, requested) ? builtin[requested]
      : requested;
    return isSafeModelName(resolved) ? resolved : null;
  }

  /**
   * The model name to ask for when this agent writes a memory summary: the configured one, else the
   * adapter's own, else null (the agent's default model). Pass it through `resolveModel` like a typed name.
   */
  summaryModel(id: string): string | null {
    return this.settings(id).summaryModel ?? this.adapters.get(id)?.defaultSummaryModel ?? null;
  }

  private async evaluate(adapter: AgentAdapter): Promise<AgentStatus> {
    const settings = this.settings(adapter.id);
    if (!settings.enabled) return this.baseStatus(adapter, false, 'disabled in configuration');

    const tier = this.effectiveSandbox(adapter.id);
    if (!adapter.capabilities.sandboxLevels.includes(tier)) {
      return this.baseStatus(adapter, false,
        `permission tier "${tier}" is not supported by this agent (supported: ${adapter.capabilities.sandboxLevels.join(', ')})`);
    }

    try {
      const probe = await adapter.probe(settings.command);
      if (!probe.available) return this.baseStatus(adapter, false, probe.detail ?? 'not available');
      return { ...this.baseStatus(adapter, true), version: probe.version };
    } catch (err) {
      return this.baseStatus(adapter, false, err instanceof Error ? err.message : String(err));
    }
  }

  private baseStatus(adapter: AgentAdapter, available: boolean, reason?: string): AgentStatus {
    const isolated = adapter.capabilities.isolation && !this.settings(adapter.id).inheritUserConfig;
    return {
      id: adapter.id,
      displayName: adapter.displayName,
      available,
      ...(reason && !available ? { reason } : {}),
      sandbox: this.effectiveSandbox(adapter.id),
      sandboxEnforcement: adapter.capabilities.sandboxEnforcement,
      isolated,
      // Measured: without a sandbox around shell commands a helper script reads the denied files, so at
      // the full-access tier nothing is claimed, whatever the adapter can do at the other tiers.
      // Nor when the user's own configuration is loaded: an allow rule or an added directory there widens
      // what the agent reads, and the connector cannot see it.
      readDeny: this.effectiveSandbox(adapter.id) === 'full-access' || !isolated ? 'none' : adapter.capabilities.readDeny,
    };
  }
}
