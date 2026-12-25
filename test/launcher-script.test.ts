// scripts/lark-agent.sh against a stand-in for the installed connector: a data directory with the
// launcher in bin/ and a tiny app in app/ that behaves like the real one where the launcher looks —
// it writes the lock file, prints the ready line and exits on SIGTERM.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const LAUNCHER = path.resolve('scripts/lark-agent.sh');

const FAKE_APP = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.LARK_CONNECTOR_HOME;
if (process.env.FAKE_FAIL) { console.log('Invalid configuration: LARK_APP_ID is required'); process.exit(1); }
fs.writeFileSync(path.join(home, '.instance.lock'), JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
fs.appendFileSync(path.join(home, 'started.log'), process.pid + ' cwd=' + process.cwd() + '\\n');
fs.writeFileSync(path.join(home, 'env-names.txt'), Object.keys(process.env).filter((k) => k.startsWith('LARK_')).sort().join(' '));
if (process.env.FAKE_NOTICE) console.log('[lark-connector] agent codex: NOT available — command not found: codex');
if (!process.env.FAKE_NEVER_READY) setTimeout(() => console.log('[lark-connector] connected to Feishu; waiting for messages'), 150);
// Like the connector before its handler was made to stay installed: a second SIGTERM during a slow shutdown ends it on the spot.
process.once('SIGTERM', () => {
  if (process.env.FAKE_IGNORE_TERM) { process.on('SIGTERM', () => {}); return; }
  setTimeout(() => {
    fs.rmSync(path.join(home, '.instance.lock'), { force: true });
    fs.writeFileSync(path.join(home, 'clean-exit'), 'yes');
    process.exit(0);
  }, Number(process.env.FAKE_SHUTDOWN_MS || 0));
});
setInterval(() => {}, 1000);
`;

const pids = new Set<number>();
const roots: string[] = [];
after(() => {
  for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function installed() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-test-')));
  roots.push(root);
  const home = path.join(root, 'data dir'); // a space: every path in the script must be quoted
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(home, 'app', 'src'), { recursive: true });
  fs.mkdirSync(path.join(home, 'app', 'node_modules', 'tsx'), { recursive: true });
  fs.copyFileSync(LAUNCHER, path.join(home, 'bin', 'lark-agent'));
  fs.chmodSync(path.join(home, 'bin', 'lark-agent'), 0o755);
  // The real app is started with "--import tsx"; a stand-in that does nothing keeps that command line working.
  fs.writeFileSync(path.join(home, 'app', 'node_modules', 'tsx', 'package.json'), JSON.stringify({ name: 'tsx', main: 'index.js' }));
  fs.writeFileSync(path.join(home, 'app', 'node_modules', 'tsx', 'index.js'), '');
  fs.writeFileSync(path.join(home, 'app', 'package.json'), JSON.stringify({ name: 'fake-app', type: 'commonjs' }));
  fs.writeFileSync(path.join(home, 'app', 'src', 'index.ts'), FAKE_APP);
  fs.writeFileSync(path.join(home, 'app', 'VERSION'), 'abc1234 2026-12-07\n');
  const run = (args: string[], env: Record<string, string> = {}, cwd: string = os.tmpdir(), command = path.join(home, 'bin', 'lark-agent')) => {
    const result = spawnSync(command, args, {
      cwd, encoding: 'utf8', timeout: 30_000,
      env: { PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: root, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', LARK_CONNECTOR_START_WAIT: '10', LARK_CONNECTOR_STOP_WAIT: '10', ...env },
    });
    return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
  };
  const lockPid = (): number | null => {
    try {
      const pid = Number(JSON.parse(fs.readFileSync(path.join(home, '.instance.lock'), 'utf8')).pid);
      pids.add(pid);
      return pid;
    } catch { return null; }
  };
  return { root, home, run, lockPid };
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 50)); }
  throw new Error(`not reached in time: ${what}`);
};

test('status before anything runs: not running, and it says which data directory it speaks for', () => {
  const s = installed();
  const { code, out } = s.run(['status']);
  assert.equal(code, 1);
  assert.match(out, /没有在运行/);
  assert.ok(out.includes(s.home));
});

test('start runs the installed copy in the background from any directory; status, logs and stop see it', async () => {
  const s = installed();
  const started = s.run(['start'], {}, '/');
  assert.equal(started.code, 0, started.out);
  assert.match(started.out, /已启动/);
  const pid = s.lockPid()!;
  assert.ok(alive(pid));
  assert.match(fs.readFileSync(path.join(s.home, 'started.log'), 'utf8'), new RegExp(`cwd=${path.join(s.home, 'app').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'it runs the copy in the data directory');

  const status = s.run(['status']);
  assert.equal(status.code, 0);
  assert.match(status.out, new RegExp(`运行中：进程 ${pid}`));

  assert.match(s.run(['logs']).out, /connected to Feishu/);
  assert.equal(fs.statSync(path.join(s.home, 'logs', 'connector.out')).mode & 0o777, 0o600);

  const again = s.run(['start']);
  assert.equal(again.code, 0);
  assert.match(again.out, /已经在运行/);
  assert.equal(fs.readFileSync(path.join(s.home, 'started.log'), 'utf8').trim().split('\n').length, 1, 'no second process');

  const stopped = s.run(['stop']);
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /已停止/);
  await until(() => !alive(pid), 'process gone');
  assert.equal(s.run(['status']).code, 1);
  assert.match(s.run(['stop']).out, /没有在运行/);
});

test('the connector is detached from the terminal that started it', () => {
  const s = installed();
  assert.equal(s.run(['start']).code, 0);
  const pid = s.lockPid()!;
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'pgid=,ppid=,tty='], { encoding: 'utf8' }).stdout.trim().split(/\s+/);
  assert.equal(Number(ps[0]), pid, 'a process group of its own: Ctrl-C in the shell that ran "start" does not reach it');
  assert.equal(Number(ps[1]), 1, 'not a child of the shell any more');
  s.run(['stop']);
});

test('a start that fails says so and shows why', () => {
  const s = installed();
  const { code, out } = s.run(['start'], { FAKE_FAIL: '1' });
  assert.equal(code, 1);
  assert.match(out, /启动失败/);
  assert.match(out, /LARK_APP_ID is required/);
  assert.equal(s.run(['status']).code, 1);
});

test('a process that runs but never connects is reported, not called started', () => {
  const s = installed();
  const { code, out } = s.run(['start'], { FAKE_NEVER_READY: '1', LARK_CONNECTOR_START_WAIT: '2' });
  assert.equal(code, 1);
  assert.match(out, /没有连上飞书/);
  s.lockPid();
  s.run(['stop']);
});

test('output of an earlier run does not count as this run being ready', () => {
  const s = installed();
  assert.equal(s.run(['start']).code, 0);
  s.lockPid();
  assert.equal(s.run(['stop']).code, 0);
  const { code, out } = s.run(['start'], { FAKE_NEVER_READY: '1', LARK_CONNECTOR_START_WAIT: '2' });
  assert.equal(code, 1, out);
  s.lockPid();
  s.run(['stop']);
});

test('restart gives a new process', async () => {
  const s = installed();
  assert.equal(s.run(['start']).code, 0);
  const first = s.lockPid()!;
  const restarted = s.run(['restart']);
  assert.equal(restarted.code, 0, restarted.out);
  await until(() => !alive(first), 'old process gone');
  const second = s.lockPid()!;
  assert.notEqual(second, first);
  assert.ok(alive(second));
  s.run(['stop']);
});

test('a process that does not stop in time is left alone unless --force is given', async () => {
  const s = installed();
  assert.equal(s.run(['start'], { FAKE_IGNORE_TERM: '1' }).code, 0);
  const pid = s.lockPid()!;
  const polite = s.run(['stop'], { LARK_CONNECTOR_STOP_WAIT: '1' });
  assert.equal(polite.code, 1);
  assert.match(polite.out, /--force/);
  assert.ok(alive(pid));
  const forced = s.run(['stop', '--force'], { LARK_CONNECTOR_STOP_WAIT: '1' });
  assert.equal(forced.code, 0, forced.out);
  await until(() => !alive(pid), 'process killed');
});

test('a lock left by a crash that now names some other process is not taken for a running connector', () => {
  const s = installed();
  fs.writeFileSync(path.join(s.home, '.instance.lock'), JSON.stringify({ pid: process.pid, startedAt: 1 }));
  assert.equal(s.run(['status']).code, 1, 'this test process is not a connector');
  const stopped = s.run(['stop']);
  assert.match(stopped.out, /没有在运行/);
  assert.ok(alive(process.pid), 'and it is never signalled');
});

test('it works through a symlink on PATH and tells version and usage', () => {
  const s = installed();
  const bin = path.join(s.root, 'elsewhere');
  fs.mkdirSync(bin);
  fs.symlinkSync(path.join(s.home, 'bin', 'lark-agent'), path.join(bin, 'lark-agent'));
  const viaLink = s.run(['status'], {}, '/', path.join(bin, 'lark-agent'));
  assert.ok(viaLink.out.includes(s.home), viaLink.out);
  assert.match(s.run(['version']).out, /abc1234/);
  assert.match(s.run(['help']).out, /start[\s\S]*stop[\s\S]*restart[\s\S]*status[\s\S]*logs[\s\S]*doctor/);
  assert.equal(s.run(['frobnicate']).code, 2);
  assert.equal(s.run([]).code, 0, 'no command shows the usage');
});

test('without an installed copy, or without node, it says what to do', () => {
  const s = installed();
  fs.rmSync(path.join(s.home, 'app'), { recursive: true });
  const noApp = s.run(['start']);
  assert.equal(noApp.code, 1);
  assert.match(noApp.out, /install\.sh/);

  const t = installed();
  const noNode = t.run(['start'], { PATH: '/usr/bin:/bin' });
  assert.equal(noNode.code, 1);
  assert.match(noNode.out, /node/);
  // The path recorded at install time is used when PATH has no node.
  fs.writeFileSync(path.join(t.home, 'bin', 'node-path'), `${process.execPath}\n`);
  const recorded = t.run(['start'], { PATH: '/usr/bin:/bin' });
  assert.equal(recorded.code, 0, recorded.out);
  t.lockPid();
  t.run(['stop'], { PATH: '/usr/bin:/bin' });
});

test('a lock that names another connector is not this one: it is neither reported as running nor signalled', async () => {
  const s = installed();
  // Something with a connector's command line that is not ours, started just now.
  const { spawn } = await import('node:child_process');
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'src/index.ts'], { stdio: 'ignore' });
  pids.add(other.pid!);
  try {
    await new Promise((r) => setTimeout(r, 300));
    // A lock left from long ago whose process id has since been given to that process.
    fs.writeFileSync(path.join(s.home, '.instance.lock'), JSON.stringify({ pid: other.pid, startedAt: Date.now() - 3600_000 }));
    assert.equal(s.run(['status']).code, 1);
    assert.match(s.run(['stop']).out, /没有在运行/);
    assert.ok(alive(other.pid!), 'the other process is left alone');
    // With the start time of that very process the lock is believed: this is what a real lock looks like.
    fs.writeFileSync(path.join(s.home, '.instance.lock'), JSON.stringify({ pid: other.pid, startedAt: Date.now() - 300 }));
    assert.equal(s.run(['status']).code, 0);
  } finally {
    other.kill('SIGKILL');
  }
});

test('asking twice to stop does not cut a slow shutdown short', async () => {
  const s = installed();
  // Long enough that the second request still finds it shutting down when the machine is busy:
  // with 2.5 seconds this failed in three of four full runs on 2026-12-25.
  assert.equal(s.run(['start'], { FAKE_SHUTDOWN_MS: '6000' }).code, 0);
  const pid = s.lockPid()!;
  const first = s.run(['stop'], { LARK_CONNECTOR_STOP_WAIT: '1' });
  assert.equal(first.code, 1, 'still shutting down');
  const second = s.run(['stop']);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /已经在停止中/);
  await until(() => !alive(pid), 'process gone');
  assert.equal(fs.existsSync(path.join(s.home, 'clean-exit')), true, 'it was allowed to finish its shutdown');
  assert.equal(fs.existsSync(path.join(s.home, '.lark-agent-stopping')), false);
});

test('restart does not start a second instance while the old one is still shutting down', async () => {
  const s = installed();
  assert.equal(s.run(['start'], { FAKE_SHUTDOWN_MS: '2500' }).code, 0);
  const pid = s.lockPid()!;
  const { code, out } = s.run(['restart'], { LARK_CONNECTOR_STOP_WAIT: '1' });
  assert.equal(code, 1);
  assert.match(out, /没有重启/);
  assert.equal(fs.readFileSync(path.join(s.home, 'started.log'), 'utf8').trim().split('\n').length, 1);
  await until(() => !alive(pid), 'old process gone');
});

test('settings exported in the calling shell do not override the data directory\'s own', () => {
  const s = installed();
  const { code, out } = s.run(['start'], { LARK_APP_ID: 'cli_from_another_instance', LARK_AGENT_SANDBOX: 'full-access', LARK_CONNECTOR_HOME: '/somewhere/else' });
  assert.equal(code, 0, out);
  s.lockPid();
  assert.equal(fs.readFileSync(path.join(s.home, 'env-names.txt'), 'utf8'), 'LARK_CONNECTOR_HOME', 'only the data directory itself is passed on');
  assert.match(out, /LARK_AGENT_SANDBOX/);
  assert.match(out, /LARK_APP_ID/);
  assert.doesNotMatch(out, /cli_from_another_instance|full-access/, 'names only, never values');
  assert.ok(fs.existsSync(path.join(s.home, 'started.log')), 'and it ran in this data directory, not the exported one');
  s.run(['stop']);
});

test('what the connector flags while starting is shown, and an upgrade\'s old copy is cleared', () => {
  const s = installed();
  fs.mkdirSync(path.join(s.home, 'app.old', 'src'), { recursive: true });
  const { code, out } = s.run(['start'], { FAKE_NOTICE: '1' });
  assert.equal(code, 0, out);
  s.lockPid();
  assert.match(out, /agent codex: NOT available/);
  assert.equal(fs.existsSync(path.join(s.home, 'app.old')), false);
  s.run(['stop']);
});

test('a wait time that is not a number is refused before anything is started', () => {
  const s = installed();
  const { code, out } = s.run(['start'], { LARK_CONNECTOR_START_WAIT: 'abc' });
  assert.equal(code, 1);
  assert.match(out, /LARK_CONNECTOR_START_WAIT/);
  assert.equal(fs.existsSync(path.join(s.home, 'started.log')), false);
});
