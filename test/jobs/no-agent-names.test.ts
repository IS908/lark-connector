import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const jobsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/infra/jobs');
const PORT_HEADER = /^\/\/ Ported from codex-lark-plugin v2\.22\.0: src\/[\w./-]+\.ts$/;
/** The ported modules. Other files may be added to the directory; these must stay ports. */
const PORTED = [
  'cronjob-diagnostic-contracts.ts',
  'job-chat-id.ts',
  'job-contracts.ts',
  'job-service.ts',
  'job-store.ts',
  'job-timezone.ts',
];
const files = fs.readdirSync(jobsDir, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .sort();

test('the ported job modules are present and each starts with its source line', () => {
  for (const name of PORTED) {
    assert.ok(files.includes(name), `${name} is missing`);
    const firstLine = fs.readFileSync(path.join(jobsDir, name), 'utf8').split('\n', 1)[0];
    assert.match(firstLine, PORT_HEADER, name);
  }
});

test('no file under src/infra/jobs refers to a .codex path', () => {
  const offenders = files.filter((name) => fs.readFileSync(path.join(jobsDir, name), 'utf8').includes('.codex'));
  assert.deepEqual(offenders, []);
});

test('no agent name appears under src/infra/jobs outside the source line', () => {
  const offenders: string[] = [];
  for (const name of files) {
    const lines = fs.readFileSync(path.join(jobsDir, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (index === 0 && PORT_HEADER.test(line)) return;
      if (/claude|codex|\bagy\b/i.test(line)) offenders.push(`${name}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('job modules import nothing from the application, agent or action layers', () => {
  const offenders: string[] = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(jobsDir, name), 'utf8');
    for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const allowed = spec.startsWith('./') || spec === '../../config.js' || spec.startsWith('../lark/');
      if (!allowed) offenders.push(`${name}: ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});
