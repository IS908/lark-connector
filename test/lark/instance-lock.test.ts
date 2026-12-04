import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { appConfig } from '../../src/config.js';
import {
  acquireLarkInstanceLock,
  isLarkInstanceLockHeld,
  LARK_INSTANCE_LOCK_PATH,
} from '../../src/infra/lark/instance-lock.js';
import { isConnectorProcessCommand } from '../../src/infra/lark/resource-governance.js';

const tmpHome = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'instance-lock-test-'));
const moduleUrl = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/infra/lark/instance-lock.ts'),
).href;

test('lock file lives directly under the data directory', async () => {
  assert.equal(LARK_INSTANCE_LOCK_PATH, path.join(appConfig.home, '.instance.lock'));

  const lock = await acquireLarkInstanceLock();
  try {
    assert.ok(lock.path.startsWith(appConfig.home + path.sep));
    assert.equal(lock.path, LARK_INSTANCE_LOCK_PATH);
    assert.ok(fs.existsSync(lock.path));
    assert.equal(isLarkInstanceLockHeld(lock, appConfig.home), true);
  } finally {
    lock.release();
  }
  assert.equal(fs.existsSync(LARK_INSTANCE_LOCK_PATH), false);
});

test('a second acquisition on the same home fails until the first is released', async () => {
  const home = tmpHome();
  const first = await acquireLarkInstanceLock(home);
  assert.equal(first.path, path.join(home, '.instance.lock'));
  assert.equal(first.pid, process.pid);

  await assert.rejects(acquireLarkInstanceLock(home));
  assert.equal(isLarkInstanceLockHeld(first, home), true);
  assert.equal(isLarkInstanceLockHeld(first, tmpHome()), false);

  first.release();
  assert.equal(isLarkInstanceLockHeld(first, home), false);

  const again = await acquireLarkInstanceLock(home);
  again.release();
});

test('a second process on the same home cannot take the lock', async () => {
  const home = tmpHome();
  const first = await acquireLarkInstanceLock(home);
  const script = [
    `const { acquireLarkInstanceLock } = await import(${JSON.stringify(moduleUrl)});`,
    'try {',
    `  const lock = await acquireLarkInstanceLock(${JSON.stringify(home)});`,
    '  lock.release();',
    "  console.log('ACQUIRED');",
    '} catch {',
    "  console.log('REFUSED');",
    '}',
  ].join('\n');
  const run = (): Promise<{ stdout: string }> => promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', '--input-type=module', '-e', script],
    { env: process.env, cwd: process.cwd() },
  );

  try {
    assert.equal((await run()).stdout.trim(), 'REFUSED');
    assert.ok(fs.existsSync(first.path), 'the refused process must not remove the holder\'s lock');
  } finally {
    first.release();
  }
  assert.equal((await run()).stdout.trim(), 'ACQUIRED');
});

test('the stop helper recognises this project\'s own process command', () => {
  assert.equal(isConnectorProcessCommand('node --import tsx src/index.ts'), true);
  assert.equal(isConnectorProcessCommand('/usr/local/bin/node /opt/lark-connector/dist/main.js'), true);
  assert.equal(isConnectorProcessCommand('python -m http.server'), false);
  assert.equal(isConnectorProcessCommand('node other-tool.js'), false);
});
