import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexAdapter } from '../src/infra/agents/codex.js';
import { fixture, ofKind, replay, req } from './helpers/adapter.js';

test('capabilities', () => {
  assert.equal(codexAdapter.id, 'codex');
  assert.deepEqual(codexAdapter.capabilities, {
    resume: true, imageInput: 'flag', sandboxLevels: ['read-only', 'workspace-write', 'full-access'],
    sandboxEnforcement: 'os', isolation: true, listModels: false, readDeny: 'none', keepsAddedDirs: false,
  });
});

test('new turn argv', () => {
  const inv = codexAdapter.buildInvocation(req({ sandbox: 'workspace-write', model: 'm x', imagePaths: ['/i.png'], extraWritableDirs: ['/w'] }));
  assert.equal(inv.command, 'codex');
  assert.deepEqual(inv.args, ['exec', '--json', '--color', 'never', '--skip-git-repo-check', '--ignore-user-config',
    '--sandbox', 'workspace-write', '-m', 'm x', '--add-dir', '/w', '--image', '/i.png', '-']);
});

test('resume argv ends with resume <id> -', () => {
  const args = codexAdapter.buildInvocation(req({ resumeSessionId: 'sid' })).args;
  assert.deepEqual(args.slice(-3), ['resume', 'sid', '-']);
  assert.ok(args.indexOf('--sandbox') < args.indexOf('resume'), 'flags come before the resume subcommand');
});

test('tier mapping', () => {
  const tier = (sandbox: 'read-only' | 'workspace-write' | 'full-access'): string => {
    const args = codexAdapter.buildInvocation(req({ sandbox })).args;
    return args[args.indexOf('--sandbox') + 1];
  };
  assert.equal(tier('read-only'), 'read-only');
  assert.equal(tier('workspace-write'), 'workspace-write');
  assert.equal(tier('full-access'), 'danger-full-access');
});

test('inheritUserConfig drops --ignore-user-config', () => {
  assert.ok(!codexAdapter.buildInvocation(req({ inheritUserConfig: true })).args.includes('--ignore-user-config'));
});

test('prompt is stdin, env passes through, command override is honoured', () => {
  const inv = codexAdapter.buildInvocation(req({ prompt: 'p $x "y"', command: '/opt/codex', env: { A: '1' } }));
  assert.equal(inv.stdin, 'p $x "y"');
  assert.deepEqual(inv.env, { A: '1' });
  assert.equal(inv.command, '/opt/codex');
  assert.ok(!inv.args.includes('p $x "y"'));
});

test('fixture turn1 → session, text OK, usage, ok result', () => {
  const events = replay(codexAdapter, fixture('codex', 'turn1.jsonl'));
  assert.deepEqual(ofKind(events, 'session'), [{ kind: 'session', sessionId: '01a24043-c827-7bc0-a517-8ac63b03883d' }]);
  assert.deepEqual(ofKind(events, 'text').map((e) => e.text), ['OK']);
  assert.deepEqual(ofKind(events, 'usage'), [{ kind: 'usage', inputTokens: 23852, cachedTokens: 0, outputTokens: 5 }]);
  assert.deepEqual(ofKind(events, 'result'), [{ kind: 'result', ok: true, text: 'OK' }]);
});

test('fixture turn2 → tool start/end around command_execution, final text is the last message', () => {
  const events = replay(codexAdapter, fixture('codex', 'turn2-resume-tool.jsonl'));
  const tools = ofKind(events, 'tool');
  assert.deepEqual(tools.map((t) => [t.phase, t.name]), [['start', 'command_execution'], ['end', 'command_execution']]);
  assert.match(tools[0].summary ?? '', /ls -la/);
  assert.equal(ofKind(events, 'result')[0].text, 'BLUE-42\n2');
  assert.equal(ofKind(events, 'text').length, 2);
});

test('garbage lines are ignored', () => {
  const parser = codexAdapter.createEventParser(req());
  assert.deepEqual(parser.push('not json'), []);
  assert.deepEqual(parser.push('[1,2]'), []);
  assert.deepEqual(parser.push('{"type":"item.completed"}'), []);
  assert.deepEqual(parser.push('{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}'), [{ kind: 'text', text: 'hi' }]);
});

test('non-zero exit → failed result carrying the stderr tail', () => {
  const events = replay(codexAdapter, '', { code: 1, stderrTail: 'Error: something broke', stdoutTail: '' });
  const [result] = ofKind(events, 'result');
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /something broke/);
});

test('exit 0 with no message → ok result with empty text', () => {
  const [result] = ofKind(replay(codexAdapter, '{"type":"thread.started","thread_id":"t"}\n'), 'result');
  assert.deepEqual(result, { kind: 'result', ok: true, text: '' });
});

test('classifyFailure', () => {
  const c = (stderrTail: string) => codexAdapter.classifyFailure({ code: 1, stderrTail, stdoutTail: '' });
  assert.equal(c(fixture('codex', 'bad-resume.err')), 'resume-invalid');
  assert.equal(c('401 Unauthorized'), 'auth');
  assert.equal(c('Not logged in. Run codex login'), 'auth');
  assert.equal(c('429 Too Many Requests: rate limit reached'), 'rate-limit');
  assert.equal(c('segfault'), 'unknown');
});
