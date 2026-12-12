// The detail each adapter hands on with a tool call: one field of its input, from the recorded streams of the real CLIs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyAdapter } from '../src/infra/agents/agy.js';
import { claudeAdapter } from '../src/infra/agents/claude.js';
import { codexAdapter } from '../src/infra/agents/codex.js';
import type { AgentAdapter } from '../src/ports/agent.js';
import { fixture, ofKind, replay } from './helpers/adapter.js';

const starts = (adapter: AgentAdapter, stream: string) => ofKind(replay(adapter, stream), 'tool').filter((t) => t.phase === 'start');
const line = (value: unknown): string => `${JSON.stringify(value)}\n`;

test('the recorded turns: each CLI\'s shell command comes through as the detail of its tool call', () => {
  assert.deepEqual(starts(claudeAdapter, fixture('claude', 'turn2-resume-tool.jsonl')).map((t) => [t.name, t.detail]), [['Bash', 'ls -A | wc -l; ls -A']]);
  assert.deepEqual(starts(agyAdapter, fixture('agy', 'turn2-resume-tool.jsonl')).map((t) => [t.name, t.detail]), [['run_command', 'ls -la']]);
  assert.deepEqual(starts(codexAdapter, fixture('codex', 'turn2-resume-tool.jsonl')).map((t) => [t.name, t.detail]),
    [['command_execution', 'ls -la find . -maxdepth 1 -type f | wc -l']], 'without the shell the CLI wraps it in, on one line');
});

test('a tool call that writes a file passes on the path, never the content', () => {
  const [write] = starts(claudeAdapter, line({
    type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/work/a.ts', content: 'SECRET-BODY' } }] },
  }));
  assert.equal(write.detail, '/work/a.ts');
  assert.doesNotMatch(JSON.stringify({ ...write, summary: undefined }), /SECRET-BODY/);

  const [edit] = starts(agyAdapter, line({
    event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_to_file', tool_info: { parameters: { TargetFile: '/work/b.md', CodeContent: 'SECRET-BODY' } } },
  }));
  assert.equal(edit.detail, '/work/b.md');
});

test('other kinds of work of the third CLI: a search by its query, a file change by its paths, anything else without a detail', () => {
  const stream = [
    { type: 'item.started', item: { id: 'i1', type: 'web_search', query: 'feishu card docs' } },
    { type: 'item.started', item: { id: 'i2', type: 'file_change', changes: [{ path: '/work/a.ts', kind: 'update' }, { path: '/work/b.ts', kind: 'add' }] } },
    { type: 'item.started', item: { id: 'i3', type: 'mcp_tool_call', server: 'docs', tool: 'search', arguments: { query: 'x', token: 'SECRET' } } },
    { type: 'item.started', item: { id: 'i4', type: 'command_execution', command: 'npm test' } },
  ].map(line).join('');
  assert.deepEqual(starts(codexAdapter, stream).map((t) => [t.name, t.detail]), [
    ['web_search', 'feishu card docs'], ['file_change', '/work/a.ts /work/b.ts'], ['mcp_tool_call', 'docs search'], ['command_execution', 'npm test'],
  ]);
});

test('a tool call with nothing to pick has no detail at all', () => {
  const [todo] = starts(claudeAdapter, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'TodoWrite', input: { todos: [{ content: 'x' }] } }] } }));
  assert.equal('detail' in todo, false);
});

test('each adapter says when the detail is a shell command, and only then', () => {
  assert.deepEqual(starts(claudeAdapter, fixture('claude', 'turn2-resume-tool.jsonl')).map((t) => t.detailKind), ['command']);
  assert.deepEqual(starts(agyAdapter, fixture('agy', 'turn2-resume-tool.jsonl')).map((t) => t.detailKind), ['command']);
  assert.deepEqual(starts(codexAdapter, fixture('codex', 'turn2-resume-tool.jsonl')).map((t) => t.detailKind), ['command']);

  const [read] = starts(claudeAdapter, line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/work/a.ts' } }] } }));
  assert.equal('detailKind' in read, false);
  const [search] = starts(agyAdapter, line({ event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'search_web', tool_info: { parameters: { query: 'x' } } } }));
  assert.equal('detailKind' in search, false);
  const others = starts(codexAdapter, [
    { type: 'item.started', item: { id: 'i1', type: 'web_search', query: 'q' } },
    { type: 'item.started', item: { id: 'i2', type: 'file_change', changes: [{ path: '/work/a.ts' }] } },
  ].map(line).join(''));
  assert.deepEqual(others.map((t) => 'detailKind' in t), [false, false]);
});
