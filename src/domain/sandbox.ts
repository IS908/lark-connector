/** Agent-neutral permission tiers. Adapters translate a tier into their own CLI flags. */
export const SANDBOX_LEVELS = ['read-only', 'workspace-write', 'full-access'] as const;
export type SandboxLevel = (typeof SANDBOX_LEVELS)[number];
