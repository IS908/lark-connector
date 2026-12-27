// A connector without a connection is still a running connector: it has to be there for the next
// attempt. Every timer it uses is one that does not keep a process alive, and so is the SDK's.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const child = path.join(root, 'test', 'fixtures', 'process', 'runtime-without-connection.ts');

function run(): Promise<{ code: number | null; out: string; ended: boolean }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, ['--import', 'tsx', '--import', './test/setup.ts', child], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    proc.stdout.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    const giveUp = setTimeout(() => { proc.kill('SIGKILL'); }, 20_000);
    proc.on('close', (code, signal) => {
      clearTimeout(giveUp);
      resolve({ code, out, ended: signal === null });
    });
  });
}

test('the process stays when a reconnect failed and no connection is left, and ends once the runtime is stopped', async () => {
  const { code, out, ended } = await run();
  assert.match(out, /still here/, `the process was gone before it could say so:\n${out}`);
  assert.ok(ended, 'after stop() nothing keeps the process: it ends by itself');
  assert.equal(code, 0);
});
