import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeAdapter } from '../src/infra/agents/claude.js';
import { fixture, ofKind, replay, req } from './helpers/adapter.js';

const BASE = ['-p', '--output-format', 'stream-json', '--verbose'];
const ISOLATION = ['--setting-sources', 'project,local', '--strict-mcp-config'];

test('capabilities', () => {
  assert.equal(claudeAdapter.id, 'claude');
  assert.deepEqual(claudeAdapter.capabilities, {
    resume: true, imageInput: 'path-in-prompt', sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'os', isolation: true, listModels: false, readDeny: 'enforced',
  });
});

test('read-only argv', () => {
  const inv = claudeAdapter.buildInvocation(req({ sandbox: 'read-only' }));
  assert.equal(inv.command, 'claude');
  assert.deepEqual(inv.args, [...BASE, ...ISOLATION, '--permission-mode', 'dontAsk', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit']);
});

test('workspace-write argv enables the OS sandbox through one --settings argument', () => {
  const args = claudeAdapter.buildInvocation(req({ sandbox: 'workspace-write' })).args;
  assert.deepEqual(args.slice(0, 7), [...BASE, ...ISOLATION]);
  assert.deepEqual(args.slice(7, 11), ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash']);
  assert.equal(args[11], '--settings');
  assert.deepEqual(JSON.parse(args[12]), { sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true } });
  assert.equal(args.length, 13);
});

test('full-access argv', () => {
  const args = claudeAdapter.buildInvocation(req({ sandbox: 'full-access' })).args;
  assert.deepEqual(args, [...BASE, ...ISOLATION, '--permission-mode', 'bypassPermissions']);
});

test('resume, model and directories', () => {
  const args = claudeAdapter.buildInvocation(req({
    sandbox: 'full-access', resumeSessionId: 'sid', model: 'm x', extraWritableDirs: ['/w'], extraReadableDirs: ['/r'],
  })).args;
  assert.deepEqual(args, [...BASE, '--resume', 'sid', '--model', 'm x', ...ISOLATION,
    '--permission-mode', 'bypassPermissions', '--add-dir', '/w', '--add-dir', '/r']);
});

test('inheritUserConfig drops the isolation flags', () => {
  const args = claudeAdapter.buildInvocation(req({ inheritUserConfig: true })).args;
  assert.ok(!args.includes('--setting-sources'));
  assert.ok(!args.includes('--strict-mcp-config'));
});

test('prompt is stdin and never an argument', () => {
  const inv = claudeAdapter.buildInvocation(req({ prompt: 'p $x "y"', command: '/opt/claude' }));
  assert.equal(inv.stdin, 'p $x "y"');
  assert.equal(inv.command, '/opt/claude');
  assert.ok(!inv.args.includes('p $x "y"'));
});

test('fixture turn1 → session with model, text OK, usage, ok result; hook noise yields nothing', () => {
  const events = replay(claudeAdapter, fixture('claude', 'turn1.jsonl'));
  assert.deepEqual(ofKind(events, 'session'), [{ kind: 'session', sessionId: '4776abc1-4695-4c2f-b503-3eb88d5af274', model: 'claude-fable-5-2' }]);
  assert.deepEqual(ofKind(events, 'text').map((e) => e.text), ['OK']);
  assert.deepEqual(ofKind(events, 'usage'), [{ kind: 'usage', inputTokens: 2 + 22309 + 11842, cachedTokens: 11842, outputTokens: 134 }]);
  assert.deepEqual(ofKind(events, 'result'), [{ kind: 'result', ok: true, text: 'OK' }]);
  assert.equal(events.length, 4);
});

test('fixture turn2 → Bash tool start/end and final text', () => {
  const events = replay(claudeAdapter, fixture('claude', 'turn2-resume-tool.jsonl'));
  const tools = ofKind(events, 'tool');
  assert.deepEqual(tools.map((t) => [t.phase, t.name]), [['start', 'Bash'], ['end', 'Bash']]);
  assert.match(tools[0].summary ?? '', /ls -A/);
  assert.equal(ofKind(events, 'result')[0].text, 'BLUE-42\n2');
  assert.equal(ofKind(events, 'session')[0].model, 'claude-haiku-5-5');
});

test('bad resume → failed result and resume-invalid', () => {
  const exit = { code: 1, stderrTail: fixture('claude', 'bad-resume.err'), stdoutTail: fixture('claude', 'bad-resume.out') };
  const [result] = ofKind(replay(claudeAdapter, fixture('claude', 'bad-resume.out'), exit), 'result');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /No conversation found/);
  assert.equal(claudeAdapter.classifyFailure(exit), 'resume-invalid');
});

test('garbage and unknown lines are ignored', () => {
  const parser = claudeAdapter.createEventParser(req());
  assert.deepEqual(parser.push('not json'), []);
  assert.deepEqual(parser.push('{"type":"assistant"}'), []);
  assert.deepEqual(parser.push('{"type":"assistant","message":{"content":"plain string"}}'), []);
  assert.deepEqual(parser.push('{"type":"system","subtype":"something_new"}'), []);
});

test('process dies without a result line → failed result from stderr', () => {
  const [result] = ofKind(replay(claudeAdapter, '', { code: 137, stderrTail: 'Killed', stdoutTail: '' }), 'result');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Killed/);
});

test('classifyFailure', () => {
  const c = (stderrTail: string) => claudeAdapter.classifyFailure({ code: 1, stderrTail, stdoutTail: '' });
  assert.equal(c('Invalid API key · Please run /login'), 'auth');
  assert.equal(c('OAuth token has expired'), 'auth');
  assert.equal(c('API Error: 429 rate limit exceeded'), 'rate-limit');
  assert.equal(c('boom'), 'unknown');
});

test('denied read paths become sandbox and permission rules at every tier', () => {
  const denied = ['/data/.env', '/data/memories'];
  const settingsOf = (sandbox: 'read-only' | 'workspace-write' | 'full-access') => {
    const args = claudeAdapter.buildInvocation(req({ sandbox, deniedReadPaths: denied })).args;
    const at = args.indexOf('--settings');
    assert.ok(at >= 0, `${sandbox}: --settings present`);
    assert.equal(args.filter((a) => a === '--settings').length, 1);
    return JSON.parse(args[at + 1]);
  };
  const ww = settingsOf('workspace-write');
  assert.deepEqual(ww.sandbox, { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, filesystem: { denyRead: denied } });
  for (const tier of ['read-only', 'workspace-write', 'full-access'] as const) {
    assert.deepEqual(settingsOf(tier).permissions.deny, ['Read(//data/.env)', 'Read(//data/.env/**)', 'Read(//data/memories)', 'Read(//data/memories/**)']);
  }
  assert.equal(settingsOf('read-only').sandbox, undefined);
});

test('without denied paths the invocation is unchanged', () => {
  assert.ok(!claudeAdapter.buildInvocation(req({ sandbox: 'read-only' })).args.includes('--settings'));
  assert.ok(!claudeAdapter.buildInvocation(req({ sandbox: 'full-access' })).args.includes('--settings'));
});
