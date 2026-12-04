/**
 * Ids of the built-in agent adapters. Kept in a file with no imports so that
 * config loading can know which per-agent settings exist without importing
 * the adapters themselves. `AgentRegistry.builtin()` must match this list.
 */
export const BUILTIN_AGENT_IDS = ['codex', 'claude', 'agy'] as const;
