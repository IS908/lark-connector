// The generated files must match the configuration schema; regenerate with `npm run gen:docs`.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AGENT_CONFIG_ITEMS, GLOBAL_CONFIG_ITEMS } from '../src/config-schema.js';
import { renderConfigDoc } from '../scripts/gen-config-doc.js';
import { renderEnvExample } from '../scripts/gen-env-example.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('.env.example is in sync with the configuration schema', () => {
  assert.equal(fs.readFileSync(path.join(root, '.env.example'), 'utf8'), renderEnvExample(), 'run `npm run gen:docs`');
});

test('docs/configuration.md is in sync with the configuration schema', () => {
  assert.equal(fs.readFileSync(path.join(root, 'docs', 'configuration.md'), 'utf8'), renderConfigDoc(), 'run `npm run gen:docs`');
});

test('the configuration reference lists every variable, and never a default for a secret', () => {
  const doc = renderConfigDoc();
  for (const item of GLOBAL_CONFIG_ITEMS) assert.ok(doc.includes(`\`${item.env}\``), item.env);
  for (const item of AGENT_CONFIG_ITEMS) assert.ok(doc.includes(`\`${item.env.replace('{ID}', '<ID>')}\``), item.env);
  const secretRow = doc.split('\n').find((l) => l.includes('`LARK_APP_SECRET`')) ?? '';
  assert.match(secretRow, /必填/);
});
