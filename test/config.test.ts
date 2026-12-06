import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';

const base = { LARK_APP_ID: 'cli_x', LARK_APP_SECRET: 's' };

test('defaults', () => {
  const c = loadConfig(base, ['a1']);
  assert.equal(c.home, path.join(os.homedir(), '.lark-connector'));
  assert.equal(c.defaultAgent, 'codex');
  assert.equal(c.agentSandbox, 'workspace-write');
  assert.equal(c.agentTimeoutMs, 600000);
  assert.equal(c.maxConcurrentTurns, 4);
  assert.equal(c.agentMaxConcurrent, 2);
  assert.equal(c.agentSwitchMode, 'handoff');
  assert.equal(c.handoffTimeoutMs, 120000);
  assert.equal(c.agentRulesFile, path.join(os.homedir(), '.claude', 'CLAUDE.md'));
  assert.deepEqual([c.progressFirstDelayMs, c.progressMaxUpdates, c.progressMinIntervalMs], [30000, 15, 15000]);
  assert.equal(c.workdir, path.join(c.home, 'workdir'));
  assert.equal(c.agentCwd, c.workdir);
  assert.equal(c.ackEmoji, 'MeMeMe');
  assert.equal(c.textChunkLimit, 4000);
  assert.equal(c.queueHandlerTimeoutMs, 0);
  assert.equal(c.inboxMaxAgeHours, 168);
  assert.equal(c.inboxMaxBytes, 200 * 1024 * 1024);
});

test('LARK_CONNECTOR_HOME moves every path', () => {
  const c = loadConfig({ ...base, LARK_CONNECTOR_HOME: '/tmp/h' }, []);
  assert.equal(c.sessionsDir, '/tmp/h/sessions');
  assert.equal(c.accessControlConfigPath, '/tmp/h/access-control.json');
  assert.equal(c.chatDefaultsPath, '/tmp/h/chat-defaults.json');
  assert.equal(c.inboxDir, '/tmp/h/inbox');
  assert.equal(c.turnsDir, '/tmp/h/turns');
  assert.equal(c.envPath, '/tmp/h/.env');
  assert.equal(c.debugLogPath, '/tmp/h/logs/debug.log');
  assert.equal(c.auditLogPath, '/tmp/h/logs/audit.log');
});

test('per-agent settings', () => {
  const c = loadConfig(
    { ...base, LARK_AGENT_A1_MODEL: 'm', LARK_AGENT_A1_SUMMARY_MODEL: 'm-small', LARK_AGENT_A1_MODEL_ALIASES: '{"n":"m-high"}', LARK_AGENT_A1_SANDBOX: 'read-only' },
    ['a1', 'a2'],
  );
  assert.deepEqual(c.agents.a1, {
    enabled: true, command: null, model: 'm', summaryModel: 'm-small', modelAliases: { n: 'm-high' },
    sandbox: 'read-only', inheritUserConfig: false, maxConcurrent: null,
  });
  assert.equal(c.agents.a2.summaryModel, null);
});

test('agent ids with dashes map to underscores in env names', () => {
  const c = loadConfig({ ...base, LARK_AGENT_MY_AGENT_ENABLED: 'false' }, ['my-agent']);
  assert.equal(c.agents['my-agent'].enabled, false);
});

test('rejects bad values', () => {
  assert.throws(() => loadConfig({ ...base, LARK_AGENT_SANDBOX: 'yolo' }, []), /LARK_AGENT_SANDBOX/);
  assert.throws(() => loadConfig({ LARK_APP_SECRET: 's' }, []), /LARK_APP_ID/);
  assert.throws(() => loadConfig({ ...base, LARK_AGENT_TIMEOUT_MS: 'abc' }, []), /LARK_AGENT_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ ...base, LARK_AGENT_A1_MODEL_ALIASES: '[1]' }, ['a1']), /LARK_AGENT_A1_MODEL_ALIASES/);
});

test('empty LARK_AGENT_RULES_FILE disables injection', () => {
  assert.equal(loadConfig({ ...base, LARK_AGENT_RULES_FILE: '' }, []).agentRulesFile, null);
});

test('error messages never contain the secret value', () => {
  try {
    loadConfig({ LARK_APP_ID: 'cli_x', LARK_APP_SECRET: 'super-secret-value', LARK_MAX_CONCURRENT_TURNS: '0' }, []);
    assert.fail('expected throw');
  } catch (err) {
    assert.match(String(err), /LARK_MAX_CONCURRENT_TURNS/);
    assert.doesNotMatch(String(err), /super-secret-value/);
  }
});

test('an explicitly empty LARK_ACK_EMOJI turns the group acknowledgement off', () => {
  assert.equal(loadConfig({ ...base, LARK_ACK_EMOJI: '' }, []).ackEmoji, '');
  assert.equal(loadConfig({ ...base, LARK_ACK_EMOJI: 'OK' }, []).ackEmoji, 'OK');
});

test('memory defaults keep the reference values', () => {
  const c = loadConfig({ ...base, LARK_CONNECTOR_HOME: '/tmp/h' }, []);
  assert.equal(c.memoryEnabled, true);
  assert.equal(c.memoryAgent, c.defaultAgent);
  assert.equal(c.memoriesDir, '/tmp/h/memories');
  assert.equal(c.privacyRulesPath, '/tmp/h/privacy-rules.md');
  assert.deepEqual(
    [c.minSearchScore, c.maxSearchResults, c.inactivityHours, c.maxEpisodeBytes, c.maxEpisodeFilesPerScope, c.maxEpisodeScopeBytes],
    [0.3, 2, 3, 65536, 200, 10485760],
  );
  assert.deepEqual(
    [c.profileDistillationEnabled, c.profileDistillationMinEpisodes, c.profileDistillationMaxEpisodes,
      c.profileDistillationCooldownMs, c.memoryDedupWindowMs],
    [false, 3, 5, 86400000, 1800000],
  );
});

test('LARK_MEMORY_AGENT follows LARK_DEFAULT_AGENT unless set', () => {
  assert.equal(loadConfig({ ...base, LARK_DEFAULT_AGENT: 'a1' }, ['a1']).memoryAgent, 'a1');
  assert.equal(loadConfig({ ...base, LARK_DEFAULT_AGENT: 'a1', LARK_MEMORY_AGENT: 'a2' }, ['a1', 'a2']).memoryAgent, 'a2');
  assert.equal(loadConfig({ ...base, LARK_MEMORY_ENABLED: 'false' }, []).memoryEnabled, false);
});

test('scheduled-job defaults', () => {
  const c = loadConfig({ ...base, LARK_CONNECTOR_HOME: '/tmp/h' }, []);
  assert.equal(c.cronEnabled, true);
  assert.equal(c.cronScanIntervalSeconds, 60);
  assert.equal(c.cronMaxLatenessHours, 6);
  assert.equal(c.cronMaxJobsPerUser, 50);
  assert.equal(c.jobsDir, '/tmp/h/jobs');
  assert.equal(c.cronTimezone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

test('scheduled-job settings are read from the environment and bounded', () => {
  const c = loadConfig({
    ...base, LARK_CRON_ENABLED: 'false', LARK_CRON_SCAN_INTERVAL: '5', LARK_CRON_MAX_LATENESS_HOURS: '0',
    LARK_CRON_MAX_JOBS_PER_USER: '1', LARK_CRON_TIMEZONE: 'Asia/Tokyo',
  }, []);
  assert.equal(c.cronEnabled, false);
  assert.equal(c.cronScanIntervalSeconds, 5);
  assert.equal(c.cronMaxLatenessHours, 0);
  assert.equal(c.cronMaxJobsPerUser, 1);
  assert.equal(c.cronTimezone, 'Asia/Tokyo');
  assert.throws(() => loadConfig({ ...base, LARK_CRON_SCAN_INTERVAL: '4' }, []), /LARK_CRON_SCAN_INTERVAL must be >= 5/);
  assert.throws(() => loadConfig({ ...base, LARK_PROGRESS_MAX_UPDATES: '21' }, []), /LARK_PROGRESS_MAX_UPDATES must be <= 20/);
  assert.equal(loadConfig({ ...base, LARK_PROGRESS_MAX_UPDATES: '20' }, []).progressMaxUpdates, 20);
  assert.throws(() => loadConfig({ ...base, LARK_CRON_SCAN_INTERVAL: '1.5' }, []), /LARK_CRON_SCAN_INTERVAL must be an integer/);
  assert.throws(() => loadConfig({ ...base, LARK_CRON_MAX_LATENESS_HOURS: '-1' }, []), /LARK_CRON_MAX_LATENESS_HOURS must be >= 0/);
  assert.throws(() => loadConfig({ ...base, LARK_CRON_MAX_JOBS_PER_USER: '0' }, []), /LARK_CRON_MAX_JOBS_PER_USER must be >= 1/);
  assert.throws(() => loadConfig({ ...base, LARK_CRON_ENABLED: 'maybe' }, []), /LARK_CRON_ENABLED must be true or false/);
});
