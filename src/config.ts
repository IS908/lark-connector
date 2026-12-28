import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dotenv from 'dotenv';
import { AGENT_CONFIG_ITEMS, GLOBAL_CONFIG_ITEMS, agentEnvName, type ConfigContext, type ConfigItem } from './config-schema.js';
import type { SandboxLevel } from './domain/sandbox.js';
import { BUILTIN_AGENT_IDS } from './infra/agents/ids.js';

export interface AgentSettings {
  enabled: boolean;
  command: string | null;
  model: string | null;
  /** Model for memory summaries and profile distillation; null leaves the choice to the adapter. */
  summaryModel: string | null;
  modelAliases: Record<string, string>;
  sandbox: SandboxLevel | null;
  inheritUserConfig: boolean;
  maxConcurrent: number | null;
}

export interface AppConfig {
  home: string;
  envPath: string;
  accessControlConfigPath: string;
  chatDefaultsPath: string;
  sessionsDir: string;
  inboxDir: string;
  workdir: string;
  turnsDir: string;
  debugLogPath: string;
  auditLogPath: string;
  memoriesDir: string;
  privacyRulesPath: string;
  jobsDir: string;

  appId: string;
  appSecret: string;
  ownerOpenId: string | null;

  defaultAgent: string;
  agentSandbox: SandboxLevel;
  agentTimeoutMs: number;
  maxConcurrentTurns: number;
  agentMaxConcurrent: number;
  handoffTimeoutMs: number;
  agentCwd: string;
  agentRulesFile: string | null;
  agents: Record<string, AgentSettings>;

  progressFirstDelayMs: number;
  progressMaxUpdates: number;
  progressMinIntervalMs: number;
  progressMode: 'card' | 'cot' | 'text' | 'off';
  progressCard: boolean;
  connectionWatch: boolean;
  progressStepDetail: 'auto' | 'names' | 'commands' | 'detail';

  ackEmoji: string;
  docCommentAckEmoji: string;
  textChunkLimit: number;
  feishuApiTimeoutMs: number;
  feishuApiRetryAttempts: number;
  feishuApiRetryBaseDelayMs: number;
  downloadTimeoutMs: number;
  downloadMaxBytes: number;
  queueHandlerTimeoutMs: number;
  replyObligationTimeoutMs: number;
  quotedContextMaxDepth: number;
  quotedContextMaxBytes: number;
  quotedCardUserFetchEnabled: boolean;
  quotedCardUserFetchCommand: string;
  quotedCardUserFetchTimeoutMs: number;
  quotedCardUserFetchMaxBytes: number;
  cardContextCacheSize: number;
  cardContextCacheTtlMs: number;
  chatTypeCacheSize: number;
  nameCacheSize: number;
  botMessageTrackerSize: number;
  latestMessageTrackerSize: number;
  inboxMaxAgeHours: number;
  inboxMaxBytes: number;
  logMaxBytes: number;
  logMaxFiles: number;
  logArchiveRetentionMonths: number;
  cronTimezone: string;

  memoryEnabled: boolean;
  memoryAgent: string;
  memoryTimeoutMs: number;
  minSearchScore: number;
  maxSearchResults: number;
  inactivityHours: number;
  maxEpisodeBytes: number;
  maxEpisodeFilesPerScope: number;
  maxEpisodeScopeBytes: number;
  profileDistillationEnabled: boolean;
  profileDistillationMinEpisodes: number;
  profileDistillationMaxEpisodes: number;
  profileDistillationCooldownMs: number;
  memoryDedupWindowMs: number;

  cronEnabled: boolean;
  cronScanIntervalSeconds: number;
  cronMaxLatenessHours: number;
  cronMinIntervalMinutes: number;
  cronMaxJobsPerUser: number;
}

export function resolveHome(env: NodeJS.ProcessEnv): string {
  const raw = env.LARK_CONNECTOR_HOME?.trim();
  if (!raw) return path.join(os.homedir(), '.lark-agent');
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
}

/** Error text names the variable and the rule, never the offending value (it may be a secret). */
function fail(envName: string, rule: string): never {
  throw new Error(`Invalid configuration: ${envName} ${rule}`);
}

function resolveDefault(item: ConfigItem, ctx: ConfigContext): unknown {
  return typeof item.default === 'function' ? (item.default as (c: ConfigContext) => unknown)(ctx) : item.default;
}

function parseItem(item: ConfigItem, envName: string, raw: string | undefined, ctx: ConfigContext): unknown {
  if (raw !== undefined && raw.trim() === '' && item.emptyAllowed) return '';
  if (raw === undefined || (raw.trim() === '' && !item.emptyIsNull)) {
    if (item.required) fail(envName, 'is required');
    return resolveDefault(item, ctx) ?? null;
  }
  const value = raw.trim();
  if (value === '' && item.emptyIsNull) return null;
  switch (item.kind) {
    case 'string':
      return value;
    case 'int': {
      if (!/^-?\d+$/.test(value)) fail(envName, 'must be an integer');
      const n = Number(value);
      if (!Number.isSafeInteger(n)) fail(envName, 'must be an integer');
      if (item.min !== undefined && n < item.min) fail(envName, `must be >= ${item.min}`);
      if (item.max !== undefined && n > item.max) fail(envName, `must be <= ${item.max}`);
      return n;
    }
    case 'float': {
      // Plain decimals only; the rule text states the range and never repeats the value.
      const min = item.min ?? Number.NEGATIVE_INFINITY;
      const max = item.max ?? Number.POSITIVE_INFINITY;
      const rule = item.min !== undefined && item.max !== undefined
        ? `must be a number between ${item.min} and ${item.max}`
        : item.min !== undefined ? `must be a number >= ${item.min}`
          : item.max !== undefined ? `must be a number <= ${item.max}` : 'must be a number';
      if (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) fail(envName, rule);
      const n = Number(value);
      if (!Number.isFinite(n) || n < min || n > max) fail(envName, rule);
      return n;
    }
    case 'bool': {
      const v = value.toLowerCase();
      if (['true', '1', 'yes', 'on'].includes(v)) return true;
      if (['false', '0', 'no', 'off'].includes(v)) return false;
      return fail(envName, 'must be true or false');
    }
    case 'choice':
      if (!item.choices?.includes(value)) fail(envName, `must be one of: ${item.choices?.join(', ')}`);
      return value;
    case 'record': {
      let parsed: unknown;
      try {
        parsed = JSON.parse(value);
      } catch {
        return fail(envName, 'must be a JSON object of string values');
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || Object.values(parsed).some((v) => typeof v !== 'string')) {
        fail(envName, 'must be a JSON object of string values');
      }
      return parsed;
    }
  }
}

export function loadConfig(env: NodeJS.ProcessEnv, agentIds: readonly string[]): AppConfig {
  const home = resolveHome(env);
  const values: Record<string, unknown> = {};
  const ctx: ConfigContext = { home, get: (field) => values[field] };
  for (const item of GLOBAL_CONFIG_ITEMS) {
    values[item.field] = parseItem(item, item.env, env[item.env], ctx);
  }

  const agents: Record<string, AgentSettings> = {};
  for (const id of agentIds) {
    const settings: Record<string, unknown> = {};
    for (const item of AGENT_CONFIG_ITEMS) {
      const envName = agentEnvName(item.env, id);
      settings[item.field] = parseItem(item, envName, env[envName], ctx);
    }
    agents[id] = settings as unknown as AgentSettings;
  }

  const expand = (p: string): string => (p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : path.resolve(p));
  values.agentCwd = expand(String(values.agentCwd));
  if (values.agentRulesFile !== null) values.agentRulesFile = expand(String(values.agentRulesFile));

  return {
    home,
    envPath: path.join(home, '.env'),
    accessControlConfigPath: path.join(home, 'access-control.json'),
    chatDefaultsPath: path.join(home, 'chat-defaults.json'),
    sessionsDir: path.join(home, 'sessions'),
    inboxDir: path.join(home, 'inbox'),
    workdir: path.join(home, 'workdir'),
    turnsDir: path.join(home, 'turns'),
    debugLogPath: path.join(home, 'logs', 'debug.log'),
    auditLogPath: path.join(home, 'logs', 'audit.log'),
    memoriesDir: path.join(home, 'memories'),
    privacyRulesPath: path.join(home, 'privacy-rules.md'),
    jobsDir: path.join(home, 'jobs'),
    ...(values as Omit<AppConfig, 'home' | 'envPath' | 'accessControlConfigPath' | 'chatDefaultsPath' | 'sessionsDir'
      | 'inboxDir' | 'workdir' | 'turnsDir' | 'debugLogPath' | 'auditLogPath' | 'memoriesDir' | 'privacyRulesPath' | 'jobsDir' | 'agents'>),
    agents,
  };
}

/** Loads `<home>/.env` without overriding variables already set, then validates. */
export function loadConfigFromProcess(): AppConfig {
  const envPath = path.join(resolveHome(process.env), '.env');
  if (fs.existsSync(envPath)) dotenv.config({ path: envPath, quiet: true });
  return loadConfig(process.env, BUILTIN_AGENT_IDS);
}

/** Process-wide configuration, read by the ported channel modules at import time. */
export const appConfig: AppConfig = loadConfigFromProcess();
