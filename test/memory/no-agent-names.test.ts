import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const memoryDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/infra/memory');
const files = fs.readdirSync(memoryDir, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .sort();
const PORT_HEADER = /^\/\/ Ported from codex-lark-plugin v2\.22\.0: src\/[\w./-]+\.ts$/;

/** Modules taken over from the reference project. */
const PORTED = [
  'boundary.ts',
  'buffer.ts',
  'distiller.ts',
  'file.ts',
  'memory-context-dedup.ts',
  'memory-enricher.ts',
  'memory-prompts.ts',
  'privacy-rules.ts',
  'profile-context-policy.ts',
  'profile-policy.ts',
  'recent-thread-context.ts',
];
/** Modules written for this project. */
const OWN = ['buffer-journal.ts', 'credential-material.ts', 'flush-gate.ts', 'search-terms.ts'];

test('the memory directory holds the ported modules and the ones written here, flat', () => {
  assert.deepEqual(files, [...PORTED, ...OWN].sort());
});

test('every ported file under src/infra/memory starts with its source line', () => {
  const offenders = PORTED.filter((name) => {
    const firstLine = fs.readFileSync(path.join(memoryDir, name), 'utf8').split('\n', 1)[0];
    return !PORT_HEADER.test(firstLine);
  });
  assert.deepEqual(offenders, []);
});

test('no file under src/infra/memory refers to a .codex path', () => {
  const offenders = files.filter((name) => fs.readFileSync(path.join(memoryDir, name), 'utf8').includes('.codex'));
  assert.deepEqual(offenders, []);
});

test('no agent name appears under src/infra/memory outside the source line', () => {
  const offenders: string[] = [];
  for (const name of files) {
    const lines = fs.readFileSync(path.join(memoryDir, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (index === 0 && PORT_HEADER.test(line)) return;
      if (/claude|codex|\bagy\b/i.test(line)) offenders.push(`${name}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});

test('memory modules import nothing from the application, agent or action layers', () => {
  const offenders: string[] = [];
  for (const name of files) {
    const text = fs.readFileSync(path.join(memoryDir, name), 'utf8');
    for (const match of text.matchAll(/from\s+'([^']+)'/g)) {
      const spec = match[1];
      if (!spec.startsWith('.')) continue;
      const allowed = spec.startsWith('./') || spec === '../../config.js' || spec.startsWith('../lark/');
      if (!allowed) offenders.push(`${name}: ${spec}`);
    }
  }
  assert.deepEqual(offenders, []);
});
