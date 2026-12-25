import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const larkDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/infra/lark');
const files = fs.readdirSync(larkDir, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .sort();
const PORT_HEADER = /^\/\/ Ported from codex-lark-plugin v2\.22\.0: src\/[\w./-]+\.ts$/;

test('the ported channel directory is not empty', () => {
  assert.ok(files.length >= 43, `expected at least 43 files in ${larkDir}, found ${files.length}`);
});

test('no file under src/infra/lark refers to a .codex path', () => {
  const offenders = files.filter((name) => fs.readFileSync(path.join(larkDir, name), 'utf8').includes('.codex'));
  assert.deepEqual(offenders, []);
});

/** Modules written for this project, with nothing taken over from the reference. */
const OWN = new Set(['connection-watch.ts', 'progress-card.ts', 'progress-cot.ts']);

test('every ported file starts with its source line', () => {
  const offenders = files.filter((name) => !OWN.has(name)).filter((name) => {
    const firstLine = fs.readFileSync(path.join(larkDir, name), 'utf8').split('\n', 1)[0];
    return !PORT_HEADER.test(firstLine);
  });
  assert.deepEqual(offenders, []);
});

test('no agent name appears under src/infra/lark outside the source line', () => {
  const offenders: string[] = [];
  for (const name of files) {
    const lines = fs.readFileSync(path.join(larkDir, name), 'utf8').split('\n');
    lines.forEach((line, index) => {
      if (index === 0 && PORT_HEADER.test(line)) return;
      if (/claude|codex|\bagy\b/i.test(line)) offenders.push(`${name}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});
