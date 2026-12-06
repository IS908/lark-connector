import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { AgentRegistry } from '../src/infra/agents/registry.js';
import { runDoctor } from '../scripts/doctor.js';
import { fakeAdapter, type FakeAdapterOptions } from './helpers/fake-adapter.js';

async function doctor(opts: {
  agents?: Record<string, FakeAdapterOptions>; env?: Record<string, string>; lists?: { users?: string[]; chats?: string[] }; nodeVersion?: string;
  jobs?: Array<{ id: string; name: string; type: 'prompt' | 'message'; agent: string; status: 'active' | 'paused' }>;
} = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-test-'));
  const specs = opts.agents ?? { a: {} };
  const ids = Object.keys(specs);
  const config = loadConfig({ LARK_APP_ID: 'cli_x', LARK_APP_SECRET: 'top-secret-value', LARK_CONNECTOR_HOME: home, LARK_AGENT_RULES_FILE: '', LARK_DEFAULT_AGENT: ids[0], ...opts.env }, ids);
  const registry = new AgentRegistry(ids.map((id) => fakeAdapter(id, specs[id])), config);
  await registry.init();
  const access = { snapshot: () => ({ allowed_user_ids: opts.lists?.users ?? [], allowed_chat_ids: opts.lists?.chats ?? [], group_no_mention_chat_ids: [] }) };
  return runDoctor({ config, registry, access, nodeVersion: opts.nodeVersion ?? '22.3.0', ...(opts.jobs ? { listJobs: async () => opts.jobs! } : {}) });
}
const has = (lines: string[], pattern: RegExp): boolean => lines.some((l) => pattern.test(l));

test('healthy setup: ok, every agent listed with version, tier and enforcement', async () => {
  const { ok, lines } = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_OWNER_OPEN_ID: 'ou_owner' } });
  assert.equal(ok, true);
  assert.ok(has(lines, /OK.*Node/));
  assert.ok(has(lines, /OK.*a .*1\.0\.0.*workspace-write/));
  assert.ok(!has(lines, /WARN/), lines.join('\n'));
});

test('the secret value never appears in the report', async () => {
  const { lines } = await doctor();
  assert.ok(!lines.join('\n').includes('top-secret-value'));
  assert.ok(has(lines, /LARK_APP_SECRET/));
});

test('empty allow-lists produce a warning but stay ok', async () => {
  const { ok, lines } = await doctor();
  assert.equal(ok, true);
  assert.ok(has(lines, /WARN.*允许名单为空/));
});

test('an allowed chat alone is enough to silence the allow-list warning', async () => {
  assert.ok(!has((await doctor({ lists: { chats: ['oc_1'] } })).lines, /允许名单为空/));
});

test('rule-enforced and non-isolated agents are flagged', async () => {
  const { ok, lines } = await doctor({ lists: { users: ['ou_1'] }, agents: { a: { capabilities: { sandboxEnforcement: 'rules', isolation: false } } } });
  assert.equal(ok, true);
  assert.ok(has(lines, /WARN.*a.*写入范围不是硬约束/));
  assert.ok(has(lines, /WARN.*a.*继承用户全局配置/));
});

test('full-access tier is flagged', async () => {
  const { lines } = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_AGENT_SANDBOX: 'full-access' } });
  assert.ok(has(lines, /WARN.*full-access/));
});

test('an unavailable agent is reported with its reason; the instance is still ok if another works', async () => {
  const { ok, lines } = await doctor({ lists: { users: ['ou_1'] }, agents: { a: {}, b: { probe: { available: false, detail: 'command not found: fake-b' } } } });
  assert.equal(ok, true);
  assert.ok(has(lines, /FAIL.*b.*command not found: fake-b/));
});

test('no usable agent → not ok', async () => {
  const { ok, lines } = await doctor({ agents: { a: { probe: { available: false, detail: 'gone' } } } });
  assert.equal(ok, false);
  assert.ok(has(lines, /FAIL.*没有任何可用的 agent/));
});

test('old Node → not ok', async () => {
  const { ok, lines } = await doctor({ nodeVersion: '20.11.0' });
  assert.equal(ok, false);
  assert.ok(has(lines, /FAIL.*Node/));
});

test('default agent that is unknown or unavailable is flagged', async () => {
  const { ok, lines } = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_DEFAULT_AGENT: 'ghost' } });
  assert.equal(ok, true);
  assert.ok(has(lines, /WARN.*LARK_DEFAULT_AGENT.*ghost/));
});

test('a configured rules file that does not exist is flagged; a missing owner is flagged', async () => {
  const { lines } = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_AGENT_RULES_FILE: '/nonexistent/rules.md' } });
  assert.ok(has(lines, /WARN.*规则文件.*\/nonexistent\/rules\.md/));
  assert.ok(has(lines, /WARN.*LARK_OWNER_OPEN_ID/));
});

test('the memory agent is checked: unknown or unavailable is a warning, memory off says so', async () => {
  assert.ok(has((await doctor({ lists: { users: ['ou_1'] }, env: { LARK_MEMORY_AGENT: 'ghost' } })).lines, /WARN.*LARK_MEMORY_AGENT.*ghost/));
  assert.ok(has((await doctor({ lists: { users: ['ou_1'] }, env: { LARK_MEMORY_ENABLED: 'false' } })).lines, /OK.*记忆：已关闭/));
  assert.ok(has((await doctor({ lists: { users: ['ou_1'] } })).lines, /OK.*记忆：已开启，由 a 归档，摘要用它的默认模型/));
});

test('doctor names the model that writes memory summaries', async () => {
  const configured = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_AGENT_A_SUMMARY_MODEL: 'cheap', LARK_AGENT_A_MODEL_ALIASES: '{"cheap":"vendor-small-1"}' } });
  assert.ok(has(configured.lines, /OK.*记忆：已开启，由 a 归档，摘要用模型 vendor-small-1/));
  const builtin = await doctor({ lists: { users: ['ou_1'] }, agents: { a: { defaultSummaryModel: 'lite' } } });
  assert.ok(has(builtin.lines, /OK.*摘要用模型 lite/));
});

test('an agent that cannot be denied read access to connector files is flagged', async () => {
  const { lines } = await doctor({ lists: { users: ['ou_1'] }, agents: { a: { capabilities: { readDeny: 'none' } } } });
  assert.ok(has(lines, /WARN.*a.*读得到/));
  assert.ok(!has((await doctor({ lists: { users: ['ou_1'] } })).lines, /读得到/));
});

test('scheduled jobs: the count and whether scheduling is on; a job whose agent cannot run is flagged', async () => {
  const jobs = [
    { id: 'j1', name: 'Digest', type: 'prompt' as const, agent: 'a', status: 'active' as const },
    { id: 'j2', name: 'Old one', type: 'prompt' as const, agent: 'gone', status: 'active' as const },
    { id: 'j3', name: 'Paused', type: 'prompt' as const, agent: 'gone', status: 'paused' as const },
    { id: 'j4', name: 'Reminder', type: 'message' as const, agent: 'gone', status: 'active' as const },
  ];
  const on = await doctor({ lists: { users: ['ou_1'] }, jobs });
  assert.ok(has(on.lines, /OK.*定时任务.*4 个.*3 个启用/));
  assert.equal(on.lines.filter((l) => /WARN.*定时任务/.test(l)).length, 1, 'only the active prompt job with an unusable agent');
  assert.ok(has(on.lines, /WARN.*Old one.*j2.*gone/));
  const off = await doctor({ lists: { users: ['ou_1'] }, jobs, env: { LARK_CRON_ENABLED: 'false' } });
  assert.ok(has(off.lines, /定时任务.*已关闭/));
  assert.ok(!has(off.lines, /WARN.*Old one/));
});

test('a work directory root too broad to wall chats off from each other is flagged', async () => {
  const broad = await doctor({ lists: { users: ['ou_1'] }, env: { LARK_AGENT_CWD: os.homedir() } });
  assert.ok(has(broad.lines, /WARN.*LARK_AGENT_CWD.*互相读/));
  assert.equal(broad.ok, true);
  assert.ok(!has((await doctor({ lists: { users: ['ou_1'] } })).lines, /LARK_AGENT_CWD.*互相读/));
});

test('an agent switched off in the configuration is listed as off, not as a failure', async () => {
  const { ok, lines } = await doctor({ lists: { users: ['ou_1'] }, agents: { a: {}, b: {} }, env: { LARK_AGENT_B_ENABLED: 'false' } });
  assert.equal(ok, true);
  assert.ok(has(lines, /^OFF\s+agent b/));
  assert.ok(!has(lines, /FAIL.*agent b/));
});
