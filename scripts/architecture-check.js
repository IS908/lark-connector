#!/usr/bin/env node
// Mechanical architecture guard. Run with `npm run check:architecture`.
//
// Layering: entrypoint -> app -> domain -> ports <- infra. Rules enforced:
//  1. src/domain and src/ports never import src/infra or src/app.
//  2. src/app imports nothing from src/infra/agents except the registry and the process runner
//     (so it can never depend on a concrete agent adapter).
//  3. src/app, src/domain, src/ports, src/infra/lark, src/infra/memory and src/infra/jobs never mention a concrete agent by name
//     (lines starting with "// Ported from" are exempt).
//  4. No runtime import cycles inside src/ (type-only imports are ignored).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const NEUTRAL_DIRS = ['src/app/', 'src/domain/', 'src/ports/', 'src/infra/lark/', 'src/infra/memory/', 'src/infra/jobs/'];
const AGENT_NAME = /claude|codex|\bagy\b/i;
const APP_ALLOWED_AGENT_FILES = new Set(['src/infra/agents/registry.ts', 'src/infra/agents/process-runner.ts']);

function listTsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

/** Relative imports of one file: [{ target (repo-relative .ts path), typeOnly }]. */
function importsOf(root, file, text) {
  const found = [];
  const add = (spec, typeOnly) => {
    if (!spec.startsWith('.')) return;
    const resolved = path.resolve(path.dirname(file), spec.replace(/\.js$/, '.ts'));
    found.push({ target: path.relative(root, resolved).split(path.sep).join('/'), typeOnly });
  };
  const statement = /(?:^|\n)\s*(import|export)\s+(type\s+)?[^;'"]*?from\s+['"]([^'"]+)['"]/g;
  for (const m of text.matchAll(statement)) add(m[3], Boolean(m[2]));
  for (const m of text.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) add(m[1], false);
  for (const m of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) add(m[1], false);
  return found;
}

function findCycles(graph) {
  // Tarjan's strongly connected components.
  let index = 0;
  const stack = [];
  const state = new Map();
  const cycles = [];
  const visit = (node) => {
    const s = { index, low: index, onStack: true };
    index++;
    state.set(node, s);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (!graph.has(next)) continue;
      const t = state.get(next);
      if (!t) {
        visit(next);
        s.low = Math.min(s.low, state.get(next).low);
      } else if (t.onStack) {
        s.low = Math.min(s.low, t.index);
      }
    }
    if (s.low === s.index) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        state.get(member).onStack = false;
        component.push(member);
      } while (member !== node);
      if (component.length > 1 || (graph.get(node) ?? []).includes(node)) cycles.push(component.sort());
    }
  };
  for (const node of graph.keys()) if (!state.has(node)) visit(node);
  return cycles;
}

export function checkArchitecture(root) {
  const violations = [];
  const graph = new Map();
  for (const file of listTsFiles(path.join(root, 'src'))) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    const imports = importsOf(root, file, text);
    graph.set(rel, imports.filter((i) => !i.typeOnly).map((i) => i.target));

    for (const { target } of imports) {
      if ((rel.startsWith('src/domain/') || rel.startsWith('src/ports/')) && (target.startsWith('src/infra/') || target.startsWith('src/app/'))) {
        violations.push(`${rel}: inner layer imports outer layer ${target}`);
      }
      if (rel.startsWith('src/app/') && target.startsWith('src/infra/agents/') && !APP_ALLOWED_AGENT_FILES.has(target)) {
        violations.push(`${rel}: application layer imports a concrete adapter module ${target}`);
      }
    }

    if (NEUTRAL_DIRS.some((dir) => rel.startsWith(dir))) {
      text.split('\n').forEach((line, i) => {
        if (line.trimStart().startsWith('// Ported from')) return;
        const hit = line.match(AGENT_NAME);
        if (hit) violations.push(`${rel}:${i + 1}: names a concrete agent ("${hit[0]}") in an agent-neutral layer`);
      });
    }
  }
  for (const cycle of findCycles(graph)) violations.push(`import cycle: ${cycle.join(' -> ')}`);
  return violations;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const violations = checkArchitecture(process.cwd());
  if (violations.length) {
    for (const v of violations) console.error(`architecture: ${v}`);
    console.error(`architecture check failed: ${violations.length} violation(s)`);
    process.exit(1);
  }
  console.error('architecture check passed');
}
