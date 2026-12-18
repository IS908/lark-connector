import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('a test process never works on the data directory or with the settings of a running connector', () => {
  const live = path.join(os.homedir(), '.lark-connector-live-for-test');
  const probe = 'process.stdout.write(JSON.stringify(Object.fromEntries(Object.entries(process.env).filter(([k]) => k.startsWith("LARK_")))))';
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--import', './test/setup.ts', '-e', probe], {
    encoding: 'utf8',
    env: { ...process.env, LARK_CONNECTOR_HOME: live, LARK_APP_ID: 'cli_live', LARK_APP_SECRET: 'live-secret', LARK_AGENT_SANDBOX: 'read-only', LARK_ACTIONS_TOKEN: 'turn-token' },
  });
  assert.equal(child.status, 0, child.stderr);
  const env = JSON.parse(child.stdout) as Record<string, string>;
  assert.deepEqual(Object.keys(env).sort(), ['LARK_APP_ID', 'LARK_APP_SECRET', 'LARK_CONNECTOR_HOME']);
  assert.notEqual(env.LARK_CONNECTOR_HOME, live);
  assert.ok(env.LARK_CONNECTOR_HOME.startsWith(os.tmpdir()), env.LARK_CONNECTOR_HOME);
  assert.deepEqual([env.LARK_APP_ID, env.LARK_APP_SECRET], ['cli_test_app_id', 'test_app_secret']);
});
