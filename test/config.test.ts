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
  assert.deepEqual([c.progressFirstDelayMs, c.progressMaxMessages, c.progressMinIntervalMs], [30000, 3, 15000]);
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
    { ...base, LARK_AGENT_A1_MODEL: 'm', LARK_AGENT_A1_MODEL_ALIASES: '{"n":"m-high"}', LARK_AGENT_A1_SANDBOX: 'read-only' },
    ['a1'],
  );
  assert.deepEqual(c.agents.a1, {
    enabled: true, command: null, model: 'm', modelAliases: { n: 'm-high' },
    sandbox: 'read-only', inheritUserConfig: false, maxConcurrent: null,
  });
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
