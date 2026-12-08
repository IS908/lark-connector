import assert from 'node:assert/strict';
import { test } from 'node:test';
import { agyAdapter, parseModelList } from '../src/infra/agents/agy.js';
import { fixture, ofKind, replay, req } from './helpers/adapter.js';

test('capabilities and default aliases', () => {
  assert.equal(agyAdapter.id, 'agy');
  assert.deepEqual(agyAdapter.capabilities, {
    resume: true, imageInput: 'path-in-prompt', sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'rules', isolation: false, listModels: true, readDeny: 'none', keepsAddedDirs: true,
  });
  assert.equal(agyAdapter.defaultModelAliases?.neon, 'gemini-4-neon-high');
});

test('workspace-write argv: prompt is one argument, sandbox flag present', () => {
  const inv = agyAdapter.buildInvocation(req({ prompt: 'p $x "y"; rm -rf /', sandbox: 'workspace-write' }));
  assert.equal(inv.command, 'agy');
  assert.deepEqual(inv.args, ['-p', 'p $x "y"; rm -rf /', '--output-format', 'stream-json', '--sandbox']);
  assert.equal(inv.stdin, null);
});

test('read-only argv: plan mode plus a deny rule for shell commands', () => {
  const args = agyAdapter.buildInvocation(req({ sandbox: 'read-only' })).args;
  assert.deepEqual(args.slice(0, 6), ['-p', 'hello', '--output-format', 'stream-json', '--mode', 'plan']);
  assert.equal(args[6], '--settings');
  assert.deepEqual(JSON.parse(args[7]), { permissions: { deny: ['command(*)'] } });
  assert.equal(args.length, 8);
});

test('full-access argv', () => {
  assert.deepEqual(agyAdapter.buildInvocation(req({ sandbox: 'full-access' })).args,
    ['-p', 'hello', '--output-format', 'stream-json', '--dangerously-skip-permissions']);
});

test('resume, model and directories', () => {
  const args = agyAdapter.buildInvocation(req({
    sandbox: 'workspace-write', resumeSessionId: 'cid', model: 'gemini-4-neon-low', extraWritableDirs: ['/w'], extraReadableDirs: ['/r'],
  })).args;
  assert.deepEqual(args, ['-p', 'hello', '--output-format', 'stream-json', '--conversation', 'cid', '--model', 'gemini-4-neon-low',
    '--sandbox', '--add-dir', '/w', '--add-dir', '/r']);
});

test('a prompt over 256 KB is rejected with a clear message', () => {
  assert.throws(() => agyAdapter.buildInvocation(req({ prompt: 'x'.repeat(256 * 1024 + 1) })), /256 KB/);
  assert.doesNotThrow(() => agyAdapter.buildInvocation(req({ prompt: 'x'.repeat(256 * 1024) })));
});

test('fixture turn1 → session, one text OK, usage, ok result', () => {
  const events = replay(agyAdapter, fixture('agy', 'turn1.jsonl'));
  assert.deepEqual(ofKind(events, 'session'), [{ kind: 'session', sessionId: '830c81b0-cbcc-4420-8ee2-79ee2239c3a2', model: undefined }]);
  assert.deepEqual(ofKind(events, 'text').map((e) => e.text), ['OK']);
  assert.deepEqual(ofKind(events, 'usage'), [{ kind: 'usage', inputTokens: 15239, cachedTokens: 0, outputTokens: 38, contextTokens: 15239 + 38 }]);
  assert.deepEqual(ofKind(events, 'result'), [{ kind: 'result', ok: true, text: 'OK' }]);
});

test('fixture turn2 → run_command tool start/end, model from init, final text', () => {
  const events = replay(agyAdapter, fixture('agy', 'turn2-resume-tool.jsonl'));
  assert.deepEqual(ofKind(events, 'tool').map((t) => [t.phase, t.name]), [['start', 'run_command'], ['end', 'run_command']]);
  assert.match(ofKind(events, 'tool')[0].summary ?? '', /ls -la/);
  assert.equal(ofKind(events, 'session')[0].model, 'gemini-4-neon-low');
  assert.deepEqual(ofKind(events, 'text').map((e) => e.text), ['BLUE-42\n2']);
  assert.equal(ofKind(events, 'result')[0].text, 'BLUE-42\n2');
});

test('bad resume → failed result and resume-invalid', () => {
  const exit = { code: 1, stderrTail: fixture('agy', 'bad-resume.err'), stdoutTail: fixture('agy', 'bad-resume.out') };
  const [result] = ofKind(replay(agyAdapter, fixture('agy', 'bad-resume.out'), exit), 'result');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /not found/);
  assert.equal(agyAdapter.classifyFailure(exit), 'resume-invalid');
});

test('garbage lines are ignored; a dead process without result fails', () => {
  const parser = agyAdapter.createEventParser(req());
  assert.deepEqual(parser.push('Fetching something...'), []);
  assert.deepEqual(parser.push('{"event":"step_update"}'), []);
  assert.deepEqual(parser.push('{"event":"brand_new_event","x":1}'), []);
  const [result] = ofKind(replay(agyAdapter, '', { code: 2, stderrTail: 'fatal: boom', stdoutTail: '' }), 'result');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /boom/);
});

test('classifyFailure', () => {
  const c = (stderrTail: string) => agyAdapter.classifyFailure({ code: 1, stderrTail, stdoutTail: '' });
  assert.equal(c('error: unauthenticated, please login'), 'auth');
  assert.equal(c('quota exceeded (429)'), 'rate-limit');
  assert.equal(c('file not found: x.txt'), 'unknown');
});

test('parseModelList keeps only tab-separated rows', () => {
  assert.deepEqual(parseModelList('Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\n\nplain line\n'),
    [{ id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }]);
});

test('at full access no directory is added: the agent can reach everything anyway, and added directories have two costs', () => {
  // Measured on 1.5.25: the CLI runs shell commands in an added directory instead of the working directory,
  // and keeps every added directory for the rest of the conversation, failing all commands once one is gone.
  const inv = agyAdapter.buildInvocation(req({ sandbox: 'full-access', extraWritableDirs: ['/w'], extraReadableDirs: ['/r'] }));
  assert.equal(inv.args.includes('--add-dir'), false);
  const sandboxed = agyAdapter.buildInvocation(req({ sandbox: 'workspace-write', extraWritableDirs: ['/w'], extraReadableDirs: ['/r'] }));
  assert.deepEqual(sandboxed.args.filter((a, i) => sandboxed.args[i - 1] === '--add-dir'), ['/w', '/r']);
});

test('what the conversation holds is the last model call of the turn, not the sum over all its calls', () => {
  const [usage] = ofKind(replay(agyAdapter, fixture('agy', 'turn2-resume-tool.jsonl')), 'usage');
  assert.equal((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), 33154 + 13547 + 216, 'the CLI reports the running total of the conversation: this turn\'s two calls and the turn before it');
  assert.equal(usage.contextTokens, 2319 + 13547 + 60);
});
