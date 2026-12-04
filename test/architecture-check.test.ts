import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
// @ts-expect-error plain JS module without type declarations
import { checkArchitecture } from '../scripts/architecture-check.js';

function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'arch-test-'));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}
const check = (files: Record<string, string>): string[] => checkArchitecture(project(files));

test('a clean layout passes', () => {
  assert.deepEqual(check({
    'src/domain/a.ts': "export const a = 1;\n",
    'src/ports/p.ts': "import type { A } from '../domain/a.js';\nexport type P = A;\n",
    'src/app/use.ts': "import { a } from '../domain/a.js';\nimport { reg } from '../infra/agents/registry.js';\nexport const u = [a, reg];\n",
    'src/infra/agents/registry.ts': "import { x } from './codex.js';\nexport const reg = x;\n",
    'src/infra/agents/codex.ts': "export const x = 'codex';\n",
    'src/infra/lark/t.ts': "// Ported from codex-lark-plugin v2.22.0: src/t.ts\nexport const t = 1;\n",
  }), []);
});

test('inner layers must not import outer layers', () => {
  const v = check({
    'src/domain/a.ts': "import { i } from '../infra/store/s.js';\nexport const a = i;\n",
    'src/ports/p.ts': "import { u } from '../app/use.js';\nexport const p = u;\n",
    'src/infra/store/s.ts': 'export const i = 1;\n',
    'src/app/use.ts': 'export const u = 1;\n',
  });
  assert.equal(v.length, 2);
  assert.ok(v.some((l: string) => l.includes('src/domain/a.ts') && l.includes('src/infra/store/s.ts')));
  assert.ok(v.some((l: string) => l.includes('src/ports/p.ts') && l.includes('src/app/use.ts')));
});

test('the application layer must not import a concrete adapter', () => {
  const v = check({
    'src/app/x.ts': "import { adapter } from '../infra/agents/some-agent.js';\nexport const y = adapter;\n",
    'src/infra/agents/some-agent.ts': 'export const adapter = 1;\n',
  });
  assert.equal(v.length, 1);
  assert.match(v[0], /src\/app\/x\.ts/);
  assert.match(v[0], /concrete adapter/);
});

test('agent names are forbidden in the neutral layers, except on a "Ported from" line', () => {
  const v = check({
    'src/app/x.ts': "export const hint = 'run codex here';\n",
    'src/domain/d.ts': '// handles Claude sessions\nexport const d = 1;\n',
    'src/infra/lark/l.ts': "// Ported from codex-lark-plugin v2.22.0: src/l.ts\nexport const cmd = 'agy';\n",
    'src/infra/lark/ok.ts': "// Ported from codex-lark-plugin v2.22.0: src/codex-thing.ts\nexport const strategy = 'legacy imagery';\n",
    'src/infra/agents/codex.ts': "export const id = 'codex';\n",
  });
  assert.equal(v.length, 3);
  assert.ok(v.some((l: string) => l.includes('src/app/x.ts:1')));
  assert.ok(v.some((l: string) => l.includes('src/domain/d.ts:1')));
  assert.ok(v.some((l: string) => l.includes('src/infra/lark/l.ts:2')));
});

test('runtime import cycles are reported; type-only cycles are not', () => {
  const cyc = check({
    'src/infra/a.ts': "import { b } from './b.js';\nexport const a = b;\n",
    'src/infra/b.ts': "import { c } from './c.js';\nexport const b = c;\n",
    'src/infra/c.ts': "import { a } from './a.js';\nexport const c = a;\n",
  });
  assert.equal(cyc.length, 1);
  assert.match(cyc[0], /cycle/);
  for (const f of ['src/infra/a.ts', 'src/infra/b.ts', 'src/infra/c.ts']) assert.ok(cyc[0].includes(f));
  assert.deepEqual(check({
    'src/infra/a.ts': "import type { B } from './b.js';\nexport type A = B;\n",
    'src/infra/b.ts': "import type { A } from './a.js';\nexport type B = A | 1;\n",
  }), []);
});

test('this repository passes', () => {
  assert.deepEqual(checkArchitecture(path.resolve('.')), []);
});
