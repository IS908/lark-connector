import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

function runDoctorCli(env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, ['--import', 'tsx', 'scripts/doctor.ts'], { env: { PATH: process.env.PATH ?? '', ...env }, timeout: 30_000 },
      (err, stdout, stderr) => resolve({ code: err ? (child.exitCode ?? 1) : 0, output: `${stdout}\n${stderr}` }));
  });
}

test('doctor without credentials explains what is missing instead of crashing', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-cli-'));
  const { code, output } = await runDoctorCli({ LARK_CONNECTOR_HOME: home });
  assert.notEqual(code, 0);
  assert.match(output, /FAIL/);
  assert.match(output, /LARK_APP_ID/);
  assert.doesNotMatch(output, /\n\s+at .*\(.*:\d+:\d+\)/, 'no stack trace');
});

test('doctor reports a broken chat-defaults.json', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-cli-'));
  fs.writeFileSync(path.join(home, 'chat-defaults.json'), '{oops');
  const { code, output } = await runDoctorCli({ LARK_CONNECTOR_HOME: home, LARK_APP_ID: 'cli_x', LARK_APP_SECRET: 's-e-c-r-e-t' });
  assert.notEqual(code, 0);
  assert.match(output, /FAIL.*chat-defaults\.json/);
  assert.doesNotMatch(output, /s-e-c-r-e-t/);
});
