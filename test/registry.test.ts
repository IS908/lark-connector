import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { BUILTIN_AGENT_IDS } from '../src/infra/agents/ids.js';
import { AgentRegistry } from '../src/infra/agents/registry.js';
import { fakeAdapter } from './helpers/fake-adapter.js';

const cfg = (env: Record<string, string>, ids: string[]) => loadConfig({ LARK_APP_ID: 'x', LARK_APP_SECRET: 's', ...env }, ids);

test('builtin adapters match BUILTIN_AGENT_IDS', () => {
  assert.deepEqual(AgentRegistry.builtin().map((a) => a.id), [...BUILTIN_AGENT_IDS]);
});

test('a failing probe disables only that agent', async () => {
  const reg = new AgentRegistry(
    [fakeAdapter('a'), fakeAdapter('b', { probe: { available: false, detail: 'command not found: fake-b' } })],
    cfg({}, ['a', 'b']),
  );
  await reg.init();
  assert.equal(reg.status('a')?.available, true);
  assert.equal(reg.status('a')?.version, '1.0.0');
  assert.equal(reg.status('b')?.available, false);
  assert.match(reg.status('b')?.reason ?? '', /command not found/);
  assert.deepEqual(reg.ids(), ['a', 'b']);
});

test('a tier the agent cannot honour disables it and names the tier', async () => {
  const reg = new AgentRegistry(
    [fakeAdapter('a', { capabilities: { sandboxLevels: ['workspace-write'] } }), fakeAdapter('b')],
    cfg({ LARK_AGENT_SANDBOX: 'read-only' }, ['a', 'b']),
  );
  await reg.init();
  assert.equal(reg.status('a')?.available, false);
  assert.match(reg.status('a')?.reason ?? '', /read-only/);
  assert.equal(reg.status('b')?.available, true);
});

test('enabled=false disables without probing', async () => {
  let probed = false;
  const adapter = fakeAdapter('a');
  adapter.probe = async () => { probed = true; return { available: true }; };
  const reg = new AgentRegistry([adapter], cfg({ LARK_AGENT_A_ENABLED: 'false' }, ['a']));
  await reg.init();
  assert.equal(reg.status('a')?.available, false);
  assert.equal(probed, false);
});

test('a probe that throws is treated as unavailable', async () => {
  const adapter = fakeAdapter('a');
  adapter.probe = async () => { throw new Error('kaboom'); };
  const reg = new AgentRegistry([adapter], cfg({}, ['a']));
  await reg.init();
  assert.equal(reg.status('a')?.available, false);
  assert.match(reg.status('a')?.reason ?? '', /kaboom/);
});

test('effectiveSandbox: per-agent setting wins over the global one', () => {
  const reg = new AgentRegistry([fakeAdapter('a'), fakeAdapter('b')], cfg({ LARK_AGENT_SANDBOX: 'read-only', LARK_AGENT_B_SANDBOX: 'full-access' }, ['a', 'b']));
  assert.equal(reg.effectiveSandbox('a'), 'read-only');
  assert.equal(reg.effectiveSandbox('b'), 'full-access');
});

test('status reports tier, enforcement and isolation', async () => {
  const reg = new AgentRegistry(
    [fakeAdapter('a', { capabilities: { sandboxEnforcement: 'rules', isolation: false } }), fakeAdapter('b')],
    cfg({ LARK_AGENT_B_INHERIT_USER_CONFIG: 'true' }, ['a', 'b']),
  );
  await reg.init();
  assert.deepEqual([reg.status('a')?.sandboxEnforcement, reg.status('a')?.isolated], ['rules', false]);
  assert.deepEqual([reg.status('b')?.sandboxEnforcement, reg.status('b')?.isolated], ['os', false]);
});

test('resolveModel: config alias > adapter alias > verbatim; null → configured default', () => {
  const reg = new AgentRegistry(
    [fakeAdapter('a', { defaultModelAliases: { fast: 'adapter-fast', neon: 'adapter-neon' } })],
    cfg({ LARK_AGENT_A_MODEL: 'default-m', LARK_AGENT_A_MODEL_ALIASES: '{"fast":"config-fast"}' }, ['a']),
  );
  assert.equal(reg.resolveModel('a', 'fast'), 'config-fast');
  assert.equal(reg.resolveModel('a', 'neon'), 'adapter-neon');
  assert.equal(reg.resolveModel('a', 'my model "x"; $(id)'), 'my model "x"; $(id)');
  assert.equal(reg.resolveModel('a', null), 'default-m');
  assert.equal(reg.resolveModel('a', '  '), 'default-m');
});

test('the configured default model is itself resolved through aliases', () => {
  const reg = new AgentRegistry([fakeAdapter('a', { defaultModelAliases: { neon: 'adapter-neon' } })], cfg({ LARK_AGENT_A_MODEL: 'neon' }, ['a']));
  assert.equal(reg.resolveModel('a', null), 'adapter-neon');
});

test('unknown ids', () => {
  const reg = new AgentRegistry([fakeAdapter('a')], cfg({}, ['a']));
  assert.equal(reg.get('nope'), undefined);
  assert.equal(reg.status('nope'), undefined);
  assert.equal(reg.resolveModel('nope', 'm'), 'm');
});

test('an adapter with no settings block gets defaults', async () => {
  const reg = new AgentRegistry([fakeAdapter('zzz')], cfg({}, []));
  await reg.init();
  assert.equal(reg.status('zzz')?.available, true);
  assert.equal(reg.settings('zzz').enabled, true);
});

test('resolveModel never resolves through the object prototype and refuses unsafe names', () => {
  const reg = new AgentRegistry([fakeAdapter('a', { defaultModelAliases: { fast: 'adapter-fast' } })], cfg({ LARK_AGENT_A_MODEL: 'default-m' }, ['a']));
  assert.equal(reg.resolveModel('a', 'constructor'), 'constructor');
  assert.equal(reg.resolveModel('a', 'toString'), 'toString');
  for (const bad of ['--dangerously-skip-permissions', '-m', 'line\nbreak', 'tab\there', 'x'.repeat(129)]) {
    assert.equal(reg.resolveModel('a', bad), 'default-m', JSON.stringify(bad));
  }
});
