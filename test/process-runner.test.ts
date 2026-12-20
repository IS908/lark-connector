import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentEvent, AgentEventParser, AgentInvocation } from '../src/ports/agent.js';
import { runCli } from '../src/infra/agents/cli-support.js';
import { buildChildEnv, killAllAgentProcesses, runAgentProcess } from '../src/infra/agents/process-runner.js';

const FAKE = path.resolve('scripts/fake-agent.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-test-'));

function invocation(steps: unknown[], extra: { args?: string[]; stdin?: string | null } = {}): AgentInvocation {
  return {
    command: process.execPath,
    args: [FAKE, ...(extra.args ?? [])],
    env: { ...(process.env as Record<string, string>), FAKE_AGENT_SCRIPT: JSON.stringify(steps) },
    stdin: extra.stdin ?? null,
  };
}

/** Every JSON line {"t": "x"} becomes a text event; anything else is ignored. */
function lineParser(): AgentEventParser {
  return {
    push(line) {
      try {
        const d = JSON.parse(line);
        return typeof d?.t === 'string' ? [{ kind: 'text', text: d.t }] : [];
      } catch {
        return [];
      }
    },
    finish: () => [],
  };
}

const texts = (events: AgentEvent[]): string[] => events.flatMap((e) => (e.kind === 'text' ? [e.text] : []));
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const run = (inv: AgentInvocation, over: Partial<Parameters<typeof runAgentProcess>[0]> = {}) =>
  runAgentProcess({ invocation: inv, cwd: tmp, parser: lineParser(), timeoutMs: 10_000, ...over });

test('collects events and exit code', async () => {
  const seen: AgentEvent[] = [];
  const r = await run(invocation([{ print: '{"t":"a"}' }, { print: '{"t":"b"}' }, { exit: 0 }]), { onEvent: (e) => seen.push(e) });
  assert.deepEqual(texts(r.events), ['a', 'b']);
  assert.deepEqual(texts(seen), ['a', 'b']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  assert.equal(r.aborted, false);
  assert.equal(r.spawnError, null);
});

test('non-zero exit code and stderr tail are reported', async () => {
  const r = await run(invocation([{ stderr: 'boom happened' }, { exit: 3 }]));
  assert.equal(r.exitCode, 3);
  assert.match(r.stderrTail, /boom happened/);
});

test('skips garbage, partial and oversize lines', async () => {
  const r = await run(invocation([
    { print: 'not json' },
    { print: '{"t":"a"}' },
    { rawRepeat: ['x', 9 * 1024 * 1024] },
    { raw: '\n' },
    { print: '{"t":"b"}' },
    { raw: '{"t":"partial-without-newline"' },
  ]));
  assert.deepEqual(texts(r.events), ['a', 'b']);
  assert.equal(r.exitCode, 0);
});

test('a final line without a trailing newline is still parsed', async () => {
  const r = await run(invocation([{ raw: '{"t":"last"}' }]));
  assert.deepEqual(texts(r.events), ['last']);
});

test('timeout kills the whole process group', async () => {
  const pidFile = path.join(tmp, 'grandchild.pid');
  const started = Date.now();
  const r = await run(invocation([{ spawnChildThatIgnoresSigterm: pidFile }, { sleep: 60_000 }]), { timeoutMs: 300, killGraceMs: 200 });
  const elapsed = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.equal(r.aborted, false);
  // The child would sleep for 60 s; the bound only has to show the run did not wait for it, with room for a loaded machine.
  assert.ok(elapsed < 20_000, `returned after ${elapsed}ms`);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(alive(pid), false, 'grandchild must be gone');
});

test('abort signal stops the run', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  const r = await run(invocation([{ sleep: 60_000 }]), { signal: controller.signal, killGraceMs: 200 });
  assert.equal(r.aborted, true);
  assert.equal(r.timedOut, false);
});

test('an already-aborted signal never starts the process', async () => {
  const marker = path.join(tmp, 'should-not-exist.json');
  const r = await run(invocation([{ dumpEnvTo: marker }]), { signal: AbortSignal.abort() });
  assert.equal(r.aborted, true);
  assert.equal(fs.existsSync(marker), false);
});

test('spawn failure is reported, not thrown', async () => {
  const r = await run({ command: '/nonexistent/agent-binary', args: [], env: {}, stdin: null });
  assert.equal(r.spawnError?.code, 'ENOENT');
  assert.equal(r.exitCode, null);
});

test('prompt goes to stdin', async () => {
  const out = path.join(tmp, 'stdin.txt');
  const prompt = 'line one\nline "two" $HOME\n';
  await run(invocation([{ readStdinTo: out }], { stdin: prompt }));
  assert.equal(fs.readFileSync(out, 'utf8'), prompt);
});

test('argv is passed verbatim without a shell', async () => {
  const out = path.join(tmp, 'argv.json');
  const marker = path.join(tmp, 'shell-was-used');
  const nasty = `a b; $(touch ${marker}) "q" 'r' \`id\``;
  await run(invocation([{ echoArgvTo: out }], { args: [nasty, '--flag'] }));
  assert.deepEqual(JSON.parse(fs.readFileSync(out, 'utf8')), [nasty, '--flag']);
  assert.equal(fs.existsSync(marker), false);
});

test('the child sees exactly the invocation env', async () => {
  const out = path.join(tmp, 'env.json');
  const inv = invocation([{ dumpEnvTo: out }]);
  inv.env = { PATH: process.env.PATH ?? '', FAKE_AGENT_SCRIPT: inv.env.FAKE_AGENT_SCRIPT, ONLY_THIS: '1' };
  await run(inv);
  const env = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(env.ONLY_THIS, '1');
  assert.equal(env.LARK_APP_SECRET, undefined);
});

test('an agent process gets nothing of the connector\'s own settings, only what it is handed on purpose', () => {
  // The connector's settings are all named LARK_…: its data directory, its app, its owner, its work
  // directory. A program started inside a turn that reads those names (this project's own tests did)
  // would work on the live instance's data.
  const env = buildChildEnv(
    {
      LARK_CONNECTOR_HOME: '/live/data', LARK_APP_ID: 'id', LARK_APP_SECRET: 's', LARK_OWNER_OPEN_ID: 'ou_owner',
      LARK_AGENT_CWD: '/live/work', LARK_FOO_TOKEN: 't', LARK_BAR_SECRET: 'u', LARK_CRON_ENABLED: 'true',
      PATH: '/bin', HOME: '/home/u', LARKSPUR: 'not ours', UNSET: undefined,
    },
    { LARK_ACTIONS_TOKEN: 'k' },
  );
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/u', LARKSPUR: 'not ours', LARK_ACTIONS_TOKEN: 'k', NO_COLOR: '1' });
});

test('a clean exit settles promptly even when a descendant keeps the pipes open, and is not a timeout', async () => {
  const started = Date.now();
  const r = await run(invocation([{ print: '{"t":"done"}' }, { spawnDetachedPipeHolder: 12_000 }, { exit: 0 }]), { timeoutMs: 30_000, killGraceMs: 200 });
  const elapsed = Date.now() - started;
  assert.deepEqual(texts(r.events), ['done']);
  assert.equal(r.exitCode, 0);
  assert.equal(r.timedOut, false);
  // Settled before the descendant let go of the pipes (12 s), and well before the timeout.
  assert.ok(elapsed < 10_000, `settled after ${elapsed}ms`);
});

test('killAllAgentProcesses stops every live child at once', async () => {
  const started = Date.now();
  const pending = [run(invocation([{ sleep: 60_000 }])), run(invocation([{ sleep: 60_000 }]))];
  await new Promise((res) => setTimeout(res, 200));
  assert.equal(killAllAgentProcesses(), 2);
  const results = await Promise.all(pending);
  assert.ok(Date.now() - started < 20_000);
  assert.ok(results.every((r) => r.exitCode === null));
  assert.equal(killAllAgentProcesses(), 0);
});

test('helper CLI calls (probe, model listing) never see the channel secret', async () => {
  process.env.LARK_APP_SECRET = 'must-not-leak';
  const out = await runCli(process.execPath, ['-e', 'console.log(process.env.LARK_APP_SECRET ?? "absent", process.env.PATH ? "path-ok" : "no-path")']);
  assert.equal(out.trim(), 'absent path-ok');
});
