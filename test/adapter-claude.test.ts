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
    sandboxEnforcement: 'os', isolation: true, listModels: false, readDeny: 'enforced', keepsAddedDirs: false,
  });
});

test('summaries default to the small model alias', () => {
  assert.equal(claudeAdapter.defaultSummaryModel, 'haiku');
});

test('read-only argv', () => {
  const inv = claudeAdapter.buildInvocation(req({ sandbox: 'read-only' }));
  assert.equal(inv.command, 'claude');
  assert.deepEqual(inv.args, [...BASE, ...ISOLATION, '--permission-mode', 'dontAsk', '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit']);
});

// Other sessions' temporary files are denied by a name pattern, which only the macOS sandbox understands.
const otherSessionsTemp = process.platform === 'darwin' ? [`/private/tmp/claude-${process.getuid?.()}/-*`, `/tmp/claude-${process.getuid?.()}/-*`] : [];
const tempRules = otherSessionsTemp.length ? { filesystem: { denyRead: otherSessionsTemp } } : {};

test('workspace-write argv enables the OS sandbox through one --settings argument', () => {
  const args = claudeAdapter.buildInvocation(req({ sandbox: 'workspace-write' })).args;
  assert.deepEqual(args.slice(0, 7), [...BASE, ...ISOLATION]);
  assert.deepEqual(args.slice(7, 11), ['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash']);
  assert.equal(args[11], '--settings');
  assert.deepEqual(JSON.parse(args[12]), { sandbox: { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, ...tempRules } });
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
  assert.deepEqual(ofKind(events, 'usage'), [{ kind: 'usage', inputTokens: 2 + 22309 + 11842, cachedTokens: 11842, outputTokens: 134, contextTokens: 2 + 22309 + 11842 + 134 }]);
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
  assert.deepEqual(ww.sandbox, { enabled: true, allowUnsandboxedCommands: false, failIfUnavailable: true, filesystem: { denyRead: [...denied, ...otherSessionsTemp] } });
  for (const tier of ['read-only', 'workspace-write', 'full-access'] as const) {
    assert.deepEqual(settingsOf(tier).permissions.deny, ['Read(//data/.env)', 'Read(//data/.env/**)', 'Read(//data/memories)', 'Read(//data/memories/**)']);
  }
  assert.equal(settingsOf('read-only').sandbox, undefined);
});

test('without denied paths the invocation is unchanged', () => {
  assert.ok(!claudeAdapter.buildInvocation(req({ sandbox: 'read-only' })).args.includes('--settings'));
  assert.ok(!claudeAdapter.buildInvocation(req({ sandbox: 'full-access' })).args.includes('--settings'));
});

const settingsFor = (over: Parameters<typeof req>[0]) => {
  const args = claudeAdapter.buildInvocation(req(over)).args;
  return JSON.parse(args[args.indexOf('--settings') + 1]);
};

test('the turn\'s own directories inside a denied area stay readable for shell commands', () => {
  const s = settingsFor({
    sandbox: 'workspace-write', deniedReadPaths: ['/data/.env', '/data/inbox', '/data/workdir'],
    allowedReadPaths: ['/data/inbox/oc_a', '/data/workdir/oc_a'],
  });
  assert.deepEqual(s.sandbox.filesystem, {
    denyRead: ['/data/.env', '/data/inbox', '/data/workdir', ...otherSessionsTemp], allowRead: ['/data/inbox/oc_a', '/data/workdir/oc_a'],
  });
});

test('a deny rule for the file tools is written only where no exception lies inside: such a rule cannot be lifted for a subdirectory', () => {
  for (const sandbox of ['read-only', 'workspace-write', 'full-access'] as const) {
    const s = settingsFor({
      sandbox, deniedReadPaths: ['/data/.env', '/data/inbox', '/data/workdir', '/data/turns'],
      allowedReadPaths: ['/data/inbox/oc_a', '/data/workdir/oc_a'],
    });
    assert.deepEqual(s.permissions.deny, ['Read(//data/.env)', 'Read(//data/.env/**)', 'Read(//data/turns)', 'Read(//data/turns/**)'], sandbox);
  }
});

test('a directory that only shares a name prefix with a denied path does not remove its deny rule', () => {
  const s = settingsFor({ sandbox: 'read-only', deniedReadPaths: ['/data/inbox'], allowedReadPaths: ['/data/inbox-other/x'] });
  assert.deepEqual(s.permissions.deny, ['Read(//data/inbox)', 'Read(//data/inbox/**)']);
});


test('shell commands cannot read what the CLI keeps about other conversations: its config directory, its global file, other sessions\' temporary files', () => {
  const fromHome = settingsFor({ sandbox: 'workspace-write', deniedReadPaths: ['/data/.env'], env: { PATH: '/bin', HOME: '/home/u' } });
  assert.deepEqual(fromHome.sandbox.filesystem, {
    denyRead: ['/data/.env', '/home/u/.claude', '/home/u/.claude.json', ...otherSessionsTemp],
    allowRead: ['/home/u/.claude/shell-snapshots'],
  });
  const configured = settingsFor({
    sandbox: 'workspace-write', deniedReadPaths: ['/data/.env'], env: { PATH: '/bin', HOME: '/home/u', CLAUDE_CONFIG_DIR: '/cfg/claude' },
  });
  assert.deepEqual(configured.sandbox.filesystem, {
    denyRead: ['/data/.env', '/cfg/claude', '/home/u/.claude.json', ...otherSessionsTemp],
    allowRead: ['/cfg/claude/shell-snapshots'],
  });
  // The file tools are kept out by the working directories; a deny rule here would also block the CLI's own saved tool output.
  assert.deepEqual(fromHome.permissions.deny, ['Read(//data/.env)', 'Read(//data/.env/**)']);
});

test('a run whose own directory lies inside the CLI\'s config directory can still read it', () => {
  const s = settingsFor({
    sandbox: 'workspace-write', cwd: '/home/u/.claude/channels/project', scratchDir: '/data/turns/turn-1', deniedReadPaths: ['/data/turns'],
    allowedReadPaths: ['/data/turns/turn-1'], env: { PATH: '/bin', HOME: '/home/u' },
  });
  assert.deepEqual(s.sandbox.filesystem.allowRead, ['/data/turns/turn-1', '/home/u/.claude/shell-snapshots', '/home/u/.claude/channels/project']);
  const whole = settingsFor({ sandbox: 'workspace-write', cwd: '/home/u/.claude', env: { PATH: '/bin', HOME: '/home/u' } });
  assert.deepEqual(whole.sandbox.filesystem.allowRead, ['/home/u/.claude/shell-snapshots'], 'the config directory itself is never reopened');
});

test('the CLI\'s own temporary files go into the run\'s scratch directory, not into a directory every conversation shares', () => {
  for (const sandbox of ['read-only', 'workspace-write', 'full-access'] as const) {
    const inv = claudeAdapter.buildInvocation(req({ sandbox, scratchDir: '/data/turns/turn-1', env: { PATH: '/bin', HOME: '/home/u' } }));
    assert.deepEqual(inv.env, { PATH: '/bin', HOME: '/home/u', CLAUDE_CODE_TMPDIR: '/data/turns/turn-1/.agent-tmp' }, sandbox);
  }
});

test('what the conversation holds is the last model call of the turn, not the sum over all its calls', () => {
  const events = replay(claudeAdapter, fixture('claude', 'turn2-resume-tool.jsonl'));
  const [usage] = ofKind(events, 'usage');
  assert.equal((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0), 4 + 25320 + 46333 + 295, 'the turn made two calls and is billed for both');
  assert.equal(usage.contextTokens, 2 + 2671 + 34491 + 131);
});

test('the window is the one of the model the session runs on; calls made by sub-agents do not count', () => {
  const call = (parent: string | null, input: number, output: number): string => JSON.stringify({
    type: 'assistant', parent_tool_use_id: parent,
    message: { content: [{ type: 'text', text: 'x' }], usage: { input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: input, output_tokens: output } },
  });
  const result = (usage: Record<string, unknown>): string => JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'done', usage: { input_tokens: 6, cache_creation_input_tokens: 300, cache_read_input_tokens: 90_000, output_tokens: 500, ...usage },
    modelUsage: { 'small-model': { contextWindow: 200_000 }, 'main-model': { contextWindow: 1_000_000 } },
  });
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'main-model' });

  const listed = replay(claudeAdapter, [init, call(null, 20_000, 10), result({ iterations: [{ input_tokens: 2, cache_creation_input_tokens: 100, cache_read_input_tokens: 30_000, output_tokens: 400 }] })].join('\n'));
  assert.deepEqual([ofKind(listed, 'usage')[0].contextTokens, ofKind(listed, 'usage')[0].contextWindow], [30_502, 1_000_000], 'the result names its last call in full');

  const unlisted = replay(claudeAdapter, [init, call(null, 20_000, 10), call('toolu_sub', 5_000, 7), call(null, 30_000, 12), call('toolu_sub', 6_000, 9), result({})].join('\n'));
  assert.deepEqual([ofKind(unlisted, 'usage')[0].contextTokens, ofKind(unlisted, 'usage')[0].contextWindow], [30_114, 1_000_000], 'else the last call of the session itself');

  const unknown = replay(claudeAdapter, [JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1', model: 'other-model' }), result({})].join('\n'));
  assert.deepEqual([ofKind(unknown, 'usage')[0].contextTokens, ofKind(unknown, 'usage')[0].contextWindow], [undefined, undefined], 'nothing to go by: no size and no window rather than a guess');
});
