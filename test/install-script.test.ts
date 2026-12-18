// install.sh end to end: answers on stdin, a throwaway home directory, and a PATH that holds only what the test puts there.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import dotenv from 'dotenv';
import { loadConfig } from '../src/config.js';

const REPO = path.resolve('.');
const SECRET = 'sEcReT0123456789abcdef';

const roots: string[] = [];
after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function sandbox(agents: string[] = ['claude'], nodeMajor?: number) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'install-test-'));
  roots.push(root);
  const home = path.join(root, 'home');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(home);
  fs.mkdirSync(bin);
  if (nodeMajor) {
    fs.writeFileSync(path.join(bin, 'node'), `#!/bin/sh\necho ${nodeMajor}\n`, { mode: 0o755 });
  } else {
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  }
  for (const agent of agents) fs.writeFileSync(path.join(bin, agent), '#!/bin/sh\necho fake\n', { mode: 0o755 });
  const run = (answers: string[], flags: string[] = [], env: Record<string, string> = {}) => {
    // --skip-app: these scenarios are about the configuration; the installed copy has its own scenarios below.
    const result = spawnSync('bash', [path.join(REPO, 'install.sh'), '--skip-deps', '--skip-doctor', '--skip-app', ...flags], {
      cwd: REPO, input: answers.map((a) => `${a}\n`).join(''), encoding: 'utf8', timeout: 30_000,
      // A UTF-8 locale, as in a real terminal: the shell must not read the Chinese text after a variable as part of its name.
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', ...env },
    });
    return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
  };
  const dataDir = path.join(home, '.lark-agent');
  return { home, bin, dataDir, envFile: path.join(dataDir, '.env'), accessFile: path.join(dataDir, 'access-control.json'), run };
}
const mode = (p: string): number => fs.statSync(p).mode & 0o777;
const assignments = (file: string): Record<string, string> => dotenv.parse(fs.readFileSync(file, 'utf8'));

// Prompt order: data directory, app id, app secret, owner open_id, one line per detected agent, default agent (only
// when more than one is enabled), permission tier, allow-list (only when an owner was given and no list exists).
test('a fresh install writes a private config with the answers, turns off agents that are not installed, and never prints the secret', () => {
  const s = sandbox(['claude']);
  const { code, out } = s.run(['', 'cli_abc123def', SECRET, 'ou_owner123', '', '', '']);
  assert.equal(code, 0, out);
  assert.equal(mode(s.dataDir), 0o700);
  assert.equal(mode(s.envFile), 0o600);
  const env = assignments(s.envFile);
  assert.deepEqual(
    [env.LARK_APP_ID, env.LARK_APP_SECRET, env.LARK_OWNER_OPEN_ID, env.LARK_DEFAULT_AGENT, env.LARK_AGENT_SANDBOX],
    ['cli_abc123def', SECRET, 'ou_owner123', 'claude', 'workspace-write'],
  );
  assert.deepEqual([env.LARK_AGENT_CODEX_ENABLED, env.LARK_AGENT_AGY_ENABLED, env.LARK_AGENT_CLAUDE_ENABLED], ['false', 'false', 'true']);
  assert.ok(!out.includes(SECRET), 'the secret is not echoed');
  // The connector itself accepts the file.
  const config = loadConfig({ ...env, LARK_CONNECTOR_HOME: s.dataDir }, ['codex', 'claude', 'agy']);
  assert.deepEqual([config.appId, config.ownerOpenId, config.defaultAgent], ['cli_abc123def', 'ou_owner123', 'claude']);
  // The owner is on the allow-list, so the bot is not open to everyone on first start.
  assert.equal(mode(s.accessFile), 0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.accessFile, 'utf8')), {
    version: 1, revision: 0, allowed_user_ids: ['ou_owner123'], allowed_chat_ids: [], group_no_mention_chat_ids: [],
  });
  assert.match(out, /npm start/);
});

test('with several agents installed each can be switched off and the default is chosen among the enabled ones', () => {
  const s = sandbox(['claude', 'codex', 'agy']);
  // claude yes, codex no, agy yes; default agy; tier read-only by number; decline the allow-list.
  const { code, out } = s.run(['', 'cli_abc123def', SECRET, 'ou_owner123', 'y', 'n', 'y', 'agy', '1', 'n']);
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /unbound variable/);
  const env = assignments(s.envFile);
  assert.deepEqual([env.LARK_AGENT_CLAUDE_ENABLED, env.LARK_AGENT_CODEX_ENABLED, env.LARK_AGENT_AGY_ENABLED], ['true', 'false', 'true']);
  assert.deepEqual([env.LARK_DEFAULT_AGENT, env.LARK_AGENT_SANDBOX], ['agy', 'read-only']);
  assert.equal(fs.existsSync(s.accessFile), false);
});

test('running it again keeps what is already configured, edits in place and leaves a private backup', () => {
  const s = sandbox(['claude']);
  assert.equal(s.run(['', 'cli_abc123def', SECRET, 'ou_owner123', '', '', '']).code, 0);
  fs.appendFileSync(s.envFile, 'LARK_AGENT_TIMEOUT_MS=123456\n');
  fs.writeFileSync(s.accessFile, JSON.stringify({ version: 1, revision: 7, allowed_user_ids: ['ou_someone_else'], allowed_chat_ids: [], group_no_mention_chat_ids: [] }));
  const before = fs.readFileSync(s.envFile, 'utf8');
  // Everything kept by pressing Enter, except a new app id.
  const { code, out } = s.run(['', 'cli_newappid99', '', '', '', '']);
  assert.equal(code, 0, out);
  const env = assignments(s.envFile);
  assert.deepEqual([env.LARK_APP_ID, env.LARK_APP_SECRET, env.LARK_OWNER_OPEN_ID, env.LARK_AGENT_TIMEOUT_MS], ['cli_newappid99', SECRET, 'ou_owner123', '123456']);
  assert.equal(fs.readFileSync(s.envFile, 'utf8').split('\n').filter((l) => l.startsWith('LARK_APP_ID=')).length, 1, 'no duplicate assignment');
  const backups = fs.readdirSync(s.dataDir).filter((f) => f.startsWith('.env.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(s.dataDir, backups[0]), 'utf8'), before);
  assert.equal(mode(path.join(s.dataDir, backups[0])), 0o600);
  assert.equal(JSON.parse(fs.readFileSync(s.accessFile, 'utf8')).revision, 7, 'an existing allow-list is left alone');
  assert.ok(!out.includes(SECRET));
});

test('an answer that cannot be right is asked again', () => {
  const s = sandbox(['claude']);
  // Bad app id, then good; empty secret, then one with a space, then good; bad open_id, then good; bad tier, then good.
  const { code, out } = s.run(['', 'not an id', 'cli_abc123def', '', 'has space', SECRET, 'me@example.com', 'ou_owner123', '', 'root', '2', '']);
  assert.equal(code, 0, out);
  const env = assignments(s.envFile);
  assert.deepEqual([env.LARK_APP_ID, env.LARK_APP_SECRET, env.LARK_OWNER_OPEN_ID, env.LARK_AGENT_SANDBOX], ['cli_abc123def', SECRET, 'ou_owner123', 'workspace-write']);
});

test('the owner can be left out; then no allow-list is written and the next steps say how to find the open_id', () => {
  const s = sandbox(['claude']);
  const { code, out } = s.run(['', 'cli_abc123def', SECRET, '', '', '']);
  assert.equal(code, 0, out);
  assert.equal(assignments(s.envFile).LARK_OWNER_OPEN_ID, undefined);
  assert.equal(fs.existsSync(s.accessFile), false);
  assert.match(out, /\/access/);
});

test('input that ends early writes nothing', () => {
  const s = sandbox(['claude']);
  const { code } = s.run(['', 'cli_abc123def']);
  assert.notEqual(code, 0);
  assert.equal(fs.existsSync(s.envFile), false);
  assert.equal(fs.existsSync(s.accessFile), false);
});

test('another data directory can be chosen, and the next steps then carry it', () => {
  const s = sandbox(['claude']);
  const custom = path.join(s.home, 'bots', 'second');
  const { code, out } = s.run([custom, 'cli_abc123def', SECRET, '', '', '']);
  assert.equal(code, 0, out);
  assert.equal(assignments(path.join(custom, '.env')).LARK_APP_ID, 'cli_abc123def');
  assert.equal(mode(custom), 0o700);
  assert.equal(fs.existsSync(s.envFile), false);
  assert.ok(out.includes(`LARK_CONNECTOR_HOME=${custom}`));
  const viaFlag = s.run(['cli_flag123456', SECRET, '', '', ''], ['--home', path.join(s.home, 'third')]);
  assert.equal(viaFlag.code, 0, viaFlag.out);
  assert.equal(assignments(path.join(s.home, 'third', '.env')).LARK_APP_ID, 'cli_flag123456');
});

test('without prompts the values come from the environment, and a missing credential stops it before anything is written', () => {
  const s = sandbox(['claude', 'codex']);
  const missing = s.run([], ['--yes'], { LARK_APP_ID: 'cli_abc123def' });
  assert.notEqual(missing.code, 0);
  assert.match(missing.out, /LARK_APP_SECRET/);
  assert.equal(fs.existsSync(s.envFile), false);
  const ok = s.run([], ['--yes'], { LARK_APP_ID: 'cli_abc123def', LARK_APP_SECRET: SECRET, LARK_OWNER_OPEN_ID: 'ou_owner123', LARK_DEFAULT_AGENT: 'codex' });
  assert.equal(ok.code, 0, ok.out);
  const env = assignments(s.envFile);
  assert.deepEqual([env.LARK_APP_ID, env.LARK_APP_SECRET, env.LARK_OWNER_OPEN_ID, env.LARK_DEFAULT_AGENT, env.LARK_AGENT_AGY_ENABLED], ['cli_abc123def', SECRET, 'ou_owner123', 'codex', 'false']);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.accessFile, 'utf8')).allowed_user_ids, ['ou_owner123']);
  assert.ok(!ok.out.includes(SECRET));
  // Run again without prompts: what the environment names replaces what the file has, the rest of the file stays.
  const again = s.run([], ['--yes'], { LARK_APP_ID: 'cli_rotated9999' });
  assert.equal(again.code, 0, again.out);
  const after = assignments(s.envFile);
  assert.deepEqual([after.LARK_APP_ID, after.LARK_APP_SECRET, after.LARK_OWNER_OPEN_ID, after.LARK_DEFAULT_AGENT], ['cli_rotated9999', SECRET, 'ou_owner123', 'codex']);
});

test('a Node that is too old stops it at once', () => {
  const s = sandbox(['claude'], 18);
  const { code, out } = s.run(['', 'cli_abc123def', SECRET, '', '', '']);
  assert.notEqual(code, 0);
  assert.match(out, /Node 22/);
  assert.equal(fs.existsSync(s.dataDir), false);
});

test('with no agent installed it says so and still writes the rest', () => {
  const s = sandbox([]);
  const { code, out } = s.run(['', 'cli_abc123def', SECRET, '', '']);
  assert.equal(code, 0, out);
  const env = assignments(s.envFile);
  assert.deepEqual([env.LARK_AGENT_CLAUDE_ENABLED, env.LARK_AGENT_CODEX_ENABLED, env.LARK_AGENT_AGY_ENABLED], ['false', 'false', 'false']);
  assert.match(out, /一个都没有启用/);
});

// ---- Review fixes

/** A config a person wrote by hand, in forms the connector's own loader accepts. */
function handWritten(s: ReturnType<typeof sandbox>, lines: string[], fileMode = 0o600, dirMode = 0o700): void {
  fs.mkdirSync(s.dataDir, { recursive: true, mode: dirMode });
  fs.chmodSync(s.dataDir, dirMode);
  fs.writeFileSync(s.envFile, `${lines.join('\n')}\n`, { mode: fileMode });
  fs.chmodSync(s.envFile, fileMode);
}

test('an existing config with loose permissions ends up private, and so does its backup', () => {
  const s = sandbox(['claude']);
  handWritten(s, ['LARK_APP_ID=cli_abc123def', `LARK_APP_SECRET=${SECRET}`], 0o644, 0o755);
  const { code, out } = s.run(['', '', '', '', '', '']);
  assert.equal(code, 0, out);
  assert.deepEqual([mode(s.dataDir), mode(s.envFile)], [0o700, 0o600]);
  const [backup] = fs.readdirSync(s.dataDir).filter((f) => f.startsWith('.env.bak-'));
  assert.equal(mode(path.join(s.dataDir, backup)), 0o600);
});

test('assignments written with spaces, export or a trailing comment are read and replaced the way the connector reads them', () => {
  const s = sandbox(['claude', 'codex']);
  handWritten(s, [
    'export LARK_APP_ID=cli_abc123def', `LARK_APP_SECRET=${SECRET}`, 'LARK_AGENT_SANDBOX=read-only # keep it tight',
    'LARK_AGENT_SANDBOX_X=untouched', 'LARK_AGENT_CODEX_ENABLED=0', 'LARK_DEFAULT_AGENT = claude',
  ]);
  // Enter everywhere: nothing may change meaning. The prompts must show what is really configured.
  const kept = s.run(['', '', '', '', '', '', '']);
  assert.equal(kept.code, 0, kept.out);
  let env = assignments(s.envFile);
  assert.deepEqual([env.LARK_APP_ID, env.LARK_AGENT_SANDBOX, env.LARK_AGENT_SANDBOX_X, env.LARK_DEFAULT_AGENT], ['cli_abc123def', 'read-only', 'untouched', 'claude']);
  assert.ok(['false', '0'].includes(env.LARK_AGENT_CODEX_ENABLED), 'an agent switched off with 0 stays off');
  assert.match(kept.out, /权限档位 \[read-only\]/);
  // Now change the tier where the last word in the file is a spaced assignment.
  fs.appendFileSync(s.envFile, 'LARK_AGENT_SANDBOX = full-access\n');
  const changed = s.run(['', '', '', '', '', '', '1']);
  assert.equal(changed.code, 0, changed.out);
  env = assignments(s.envFile);
  assert.equal(env.LARK_AGENT_SANDBOX, 'read-only', 'what the summary says is what the connector will read');
  assert.equal(env.LARK_AGENT_SANDBOX_X, 'untouched');
});

test('a secret that is kept is left exactly as it was written', () => {
  const s = sandbox(['claude']);
  handWritten(s, ['LARK_APP_ID=cli_abc123def', 'LARK_APP_SECRET="ab#cd ef"']);
  const { code, out } = s.run(['', '', '', '', '', '']);
  assert.equal(code, 0, out);
  assert.ok(fs.readFileSync(s.envFile, 'utf8').includes('LARK_APP_SECRET="ab#cd ef"\n'));
});

test('a stored default agent that is no longer enabled is replaced, and the person is told', () => {
  const s = sandbox(['claude']);
  handWritten(s, ['LARK_APP_ID=cli_abc123def', `LARK_APP_SECRET=${SECRET}`, 'LARK_DEFAULT_AGENT=agy']);
  const { code, out } = s.run(['', '', '', '', '', '']);
  assert.equal(code, 0, out);
  assert.equal(assignments(s.envFile).LARK_DEFAULT_AGENT, 'claude');
  assert.match(out, /原来的默认 agent agy/);
});

test('without prompts a tier or default agent that cannot be used stops it instead of being replaced quietly', () => {
  const s = sandbox(['claude']);
  const base = { LARK_APP_ID: 'cli_abc123def', LARK_APP_SECRET: SECRET };
  const badTier = s.run([], ['--yes'], { ...base, LARK_AGENT_SANDBOX: 'read_only' });
  assert.notEqual(badTier.code, 0);
  assert.match(badTier.out, /LARK_AGENT_SANDBOX/);
  const badAgent = s.run([], ['--yes'], { ...base, LARK_DEFAULT_AGENT: 'agy' });
  assert.notEqual(badAgent.code, 0);
  assert.match(badAgent.out, /LARK_DEFAULT_AGENT/);
  assert.equal(fs.existsSync(s.envFile), false);
});

test('a failure while writing leaves the old config untouched and no half-written files', () => {
  const s = sandbox(['claude']);
  assert.equal(s.run(['', 'cli_abc123def', SECRET, '', '', '']).code, 0);
  const before = fs.readFileSync(s.envFile, 'utf8');
  // From here on every rename fails, as on a full or read-only disk.
  fs.writeFileSync(path.join(s.bin, 'mv'), '#!/bin/sh\necho "mv: simulated failure" >&2\nexit 1\n', { mode: 0o755 });
  const failed = s.run(['', 'cli_changed9999', '', 'ou_owner123', '', '3', '']);
  assert.notEqual(failed.code, 0);
  assert.equal(fs.readFileSync(s.envFile, 'utf8'), before);
  assert.equal(fs.existsSync(s.accessFile), false);
  assert.deepEqual(fs.readdirSync(s.dataDir).filter((f) => f.includes('.tmp')), [], 'no temporary files left behind');
  const fresh = sandbox(['claude']);
  fs.writeFileSync(path.join(fresh.bin, 'mv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.notEqual(fresh.run(['', 'cli_abc123def', SECRET, '', '', '']).code, 0);
  assert.equal(fs.existsSync(fresh.envFile), false, 'a first install that fails leaves no config that would start with defaults');
});

test('a config that is a link to a file elsewhere is refused rather than replaced', () => {
  const s = sandbox(['claude']);
  const real = path.join(s.home, 'dotfiles-env');
  fs.writeFileSync(real, `LARK_APP_ID=cli_abc123def\nLARK_APP_SECRET=${SECRET}\n`, { mode: 0o600 });
  fs.mkdirSync(s.dataDir, { mode: 0o700 });
  fs.symlinkSync(real, s.envFile);
  const { code, out } = s.run(['', 'cli_changed9999', '', '', '', '']);
  assert.notEqual(code, 0);
  assert.match(out, /链接/);
  assert.equal(fs.lstatSync(s.envFile).isSymbolicLink(), true);
  assert.match(fs.readFileSync(real, 'utf8'), /cli_abc123def/);
});

test('it runs to the end in a double-byte Chinese locale and from a relative path with CDPATH set', () => {
  const s = sandbox(['claude', 'codex']);
  const gbk = s.run(['', 'cli_abc123def', SECRET, '', '', '', '', ''], [], { LANG: 'zh_CN.GBK', LC_ALL: 'zh_CN.GBK' });
  assert.equal(gbk.code, 0, gbk.out);
  assert.match(gbk.out, /npm start/);
  assert.equal(assignments(s.envFile).LARK_APP_ID, 'cli_abc123def');
  const other = sandbox(['claude']);
  const viaRelative = spawnSync('bash', [path.join(path.basename(REPO), 'install.sh'), '--skip-deps', '--skip-doctor', '--skip-app'], {
    cwd: path.dirname(REPO), input: ['', 'cli_abc123def', SECRET, '', '', ''].map((a) => `${a}\n`).join(''), encoding: 'utf8', timeout: 30_000,
    env: { HOME: other.home, PATH: `${other.bin}:/usr/bin:/bin`, CDPATH: path.dirname(REPO) },
  });
  assert.equal(viaRelative.status, 0, `${viaRelative.stdout}\n${viaRelative.stderr}`);
  assert.equal(assignments(other.envFile).LARK_APP_ID, 'cli_abc123def');
});

test('running it again says that a running connector has to be restarted', () => {
  const s = sandbox(['claude']);
  const first = s.run(['', 'cli_abc123def', SECRET, '', '', '']);
  assert.doesNotMatch(first.out, /如果 connector 正在运行/);
  const second = s.run(['', '', '', 'ou_owner123', '', '', '']);
  assert.equal(second.code, 0, second.out);
  assert.match(second.out, /如果 connector 正在运行，需要重启/);
});

test('an existing directory with other files in it is only taken over after a yes', () => {
  const s = sandbox(['claude']);
  const used = path.join(s.home, 'documents');
  fs.mkdirSync(used, { mode: 0o755 });
  fs.writeFileSync(path.join(used, 'notes.txt'), 'mine');
  const declined = s.run([used, '']);
  assert.notEqual(declined.code, 0);
  assert.equal(mode(used), 0o755, 'permissions untouched');
  assert.equal(fs.existsSync(path.join(used, '.env')), false);
  const accepted = s.run([used, 'y', 'cli_abc123def', SECRET, '', '', '']);
  assert.equal(accepted.code, 0, accepted.out);
  assert.equal(mode(used), 0o700);
  assert.equal(fs.readFileSync(path.join(used, 'notes.txt'), 'utf8'), 'mine');
});

// ---------- the installed copy and the lark-agent command ----------

const FAKE_APP = `
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.LARK_CONNECTOR_HOME;
fs.writeFileSync(path.join(home, '.instance.lock'), JSON.stringify({ pid: process.pid }));
setTimeout(() => console.log('[lark-connector] connected to Feishu; waiting for messages'), 100);
process.on('SIGTERM', () => { fs.rmSync(path.join(home, '.instance.lock'), { force: true }); process.exit(0); });
setInterval(() => {}, 1000);
`;

/** A small stand-in for the source tree, so installing a copy of it is quick: the real install.sh and launcher, a tiny app. */
function sourceTree() {
  const s = sandbox(['claude']);
  const tree = path.join(path.dirname(s.home), 'source tree'); // a space: every path must be quoted
  fs.mkdirSync(path.join(tree, 'src'), { recursive: true });
  fs.mkdirSync(path.join(tree, 'scripts'));
  fs.mkdirSync(path.join(tree, 'node_modules', 'tsx'), { recursive: true });
  fs.mkdirSync(path.join(tree, 'test'));
  fs.copyFileSync(path.join(REPO, 'install.sh'), path.join(tree, 'install.sh'));
  fs.copyFileSync(path.join(REPO, '.env.example'), path.join(tree, '.env.example'));
  fs.copyFileSync(path.join(REPO, 'scripts', 'lark-agent.sh'), path.join(tree, 'scripts', 'lark-agent.sh'));
  fs.writeFileSync(path.join(tree, 'package.json'), JSON.stringify({ name: 'fake-app', type: 'commonjs' }));
  fs.writeFileSync(path.join(tree, 'package-lock.json'), '{}');
  fs.writeFileSync(path.join(tree, 'tsconfig.json'), '{}');
  fs.writeFileSync(path.join(tree, 'src', 'index.ts'), FAKE_APP);
  fs.writeFileSync(path.join(tree, 'test', 'not-shipped.test.ts'), '');
  fs.writeFileSync(path.join(tree, 'node_modules', 'tsx', 'package.json'), JSON.stringify({ name: 'tsx', main: 'index.js' }));
  fs.writeFileSync(path.join(tree, 'node_modules', 'tsx', 'index.js'), '');
  const env = { HOME: s.home, PATH: `${s.bin}:/usr/bin:/bin`, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', SHELL: '/bin/zsh' };
  const install = (answers: string[], flags: string[] = [], extraEnv: Record<string, string> = {}) => {
    const result = spawnSync('bash', [path.join(tree, 'install.sh'), '--skip-deps', '--skip-doctor', ...flags], {
      cwd: '/', input: answers.map((a) => `${a}\n`).join(''), encoding: 'utf8', timeout: 60_000, env: { ...env, ...extraEnv },
    });
    return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
  };
  const agent = (args: string[]) => {
    const result = spawnSync(path.join(s.dataDir, 'bin', 'lark-agent'), args, { cwd: '/', encoding: 'utf8', timeout: 30_000, env: { ...env, LARK_CONNECTOR_START_WAIT: '10', LARK_CONNECTOR_STOP_WAIT: '10' } });
    return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
  };
  return { ...s, tree, install, agent, rc: path.join(s.home, '.zshrc') };
}
// Prompt order with the installed copy: … allow-list, then whether to put the command on PATH.
const FIRST = ['', 'cli_abc123def', SECRET, 'ou_owner123', '', '', ''];

test('the install leaves a copy of the program and a lark-agent command in the data directory, and puts it on PATH when asked', () => {
  const s = sourceTree();
  const { code, out } = s.install([...FIRST, 'y']);
  assert.equal(code, 0, out);
  const app = path.join(s.dataDir, 'app');
  assert.equal(fs.readFileSync(path.join(app, 'src', 'index.ts'), 'utf8'), FAKE_APP);
  assert.ok(fs.existsSync(path.join(app, 'node_modules', 'tsx', 'index.js')), 'with its dependencies');
  assert.ok(fs.existsSync(path.join(app, 'package.json')));
  assert.equal(fs.existsSync(path.join(app, 'test')), false, 'only what is needed to run');
  assert.equal(fs.existsSync(path.join(app, 'install.sh')), false);
  assert.match(fs.readFileSync(path.join(app, 'VERSION'), 'utf8'), /\d{4}-\d{2}-\d{2}/);
  assert.equal(mode(path.join(s.dataDir, 'bin', 'lark-agent')), 0o700);
  assert.equal(fs.readFileSync(path.join(s.dataDir, 'bin', 'node-path'), 'utf8').trim(), path.join(s.bin, 'node'));
  assert.equal(fs.readdirSync(s.dataDir).filter((n) => n.startsWith('app.')).length, 0, 'no leftovers of the copy');

  const rc = fs.readFileSync(s.rc, 'utf8');
  assert.match(rc, /export PATH="\$HOME\/\.lark-agent\/bin:\$PATH"/);
  assert.match(out, /lark-agent start/);
  // The terminal the install ran in does not have the new PATH: the exact command that gives it is printed.
  assert.ok(out.includes(`source ${s.rc}`), out);
  assert.doesNotMatch(out, /npm start/, 'the source directory is not needed to start it');
  assert.ok(!out.includes(SECRET));
});

test('the installed command starts and stops the installed copy, from anywhere', () => {
  const s = sourceTree();
  assert.equal(s.install([...FIRST, 'n']).code, 0);
  assert.equal(fs.existsSync(s.rc), false, 'declined: the shell profile is not touched');
  const started = s.agent(['start']);
  assert.equal(started.code, 0, started.out);
  const pid = Number(JSON.parse(fs.readFileSync(path.join(s.dataDir, '.instance.lock'), 'utf8')).pid);
  try {
    assert.equal(s.agent(['status']).code, 0);
    assert.match(s.agent(['version']).out, /\d{4}-\d{2}-\d{2}/);
  } finally {
    const stopped = s.agent(['stop']);
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    assert.equal(stopped.code, 0, stopped.out);
  }
});

test('declining PATH prints the full path to use; the profile is written once however often the install runs', () => {
  const declined = sourceTree();
  const { out } = declined.install([...FIRST, 'n']);
  assert.ok(out.includes(`${path.join(declined.dataDir, 'bin', 'lark-agent')} start`), out);

  const s = sourceTree();
  assert.equal(s.install([...FIRST, 'y']).code, 0);
  // Second run: data directory, app id, secret (keep), owner, agent, tier — and no PATH question, it is there already.
  const again = s.install(['', '', '', '', '', '']);
  assert.equal(again.code, 0, again.out);
  assert.equal(fs.readFileSync(s.rc, 'utf8').match(/lark-agent\/bin/g)?.length, 1);
  assert.doesNotMatch(again.out, /加入 PATH/, 'not asked again');
});

test('running it again replaces the copy with the current source', () => {
  const s = sourceTree();
  assert.equal(s.install([...FIRST, 'n']).code, 0);
  fs.writeFileSync(path.join(s.tree, 'src', 'index.ts'), `${FAKE_APP}// newer`);
  fs.writeFileSync(path.join(s.tree, 'src', 'added.ts'), '');
  fs.writeFileSync(path.join(s.dataDir, 'app', 'src', 'removed-upstream.ts'), '');
  const { code, out } = s.install(['', '', '', '', '', '', 'n']);
  assert.equal(code, 0, out);
  const app = path.join(s.dataDir, 'app');
  assert.match(fs.readFileSync(path.join(app, 'src', 'index.ts'), 'utf8'), /\/\/ newer$/);
  assert.ok(fs.existsSync(path.join(app, 'src', 'added.ts')));
  assert.equal(fs.existsSync(path.join(app, 'src', 'removed-upstream.ts')), false, 'the copy is replaced, not merged');
  assert.equal(fs.readdirSync(s.dataDir).filter((n) => n.startsWith('app.')).length, 0, 'nothing is running, so the old copy is not kept');
  assert.match(out, /程序已更新/);
});

test('--yes never edits the shell profile unless --add-to-path is given', () => {
  const quiet = sourceTree();
  const env = { LARK_APP_ID: 'cli_abc123def', LARK_APP_SECRET: SECRET };
  assert.equal(quiet.install([], ['--yes'], env).code, 0);
  assert.equal(fs.existsSync(quiet.rc), false);
  assert.ok(fs.existsSync(path.join(quiet.dataDir, 'bin', 'lark-agent')));

  const asked = sourceTree();
  assert.equal(asked.install([], ['--yes', '--add-to-path'], env).code, 0);
  assert.match(fs.readFileSync(asked.rc, 'utf8'), /lark-agent\/bin/);
});

test('without dependencies in the source directory the install stops before asking anything', () => {
  const s = sourceTree();
  fs.rmSync(path.join(s.tree, 'node_modules'), { recursive: true });
  const { code, out } = s.install([...FIRST, 'y']);
  assert.equal(code, 1);
  assert.match(out, /node_modules/);
  assert.equal(fs.existsSync(s.envFile), false);
});

// The profile line is read back by a real zsh, found on the same PATH the probe runs with. macOS ships one; elsewhere it may be absent.
const PROBE_PATH = '/usr/bin:/bin';
const HAS_ZSH = spawnSync('zsh', ['-c', 'exit 0'], { env: { PATH: PROBE_PATH } }).status === 0;

test('a data directory elsewhere gets its own command, and the profile line names that directory', { skip: HAS_ZSH ? false : `no zsh on ${PROBE_PATH}` }, () => {
  const s = sourceTree();
  const other = path.join(s.home, 'second "bot" $dir');
  const { code, out } = s.install(['cli_abc123def', SECRET, 'ou_owner123', '', '', '', 'y'], ['--home', other]);
  assert.equal(code, 0, out);
  assert.ok(fs.existsSync(path.join(other, 'bin', 'lark-agent')));
  // The line must survive being read by a shell: the directory name has quotes and a dollar sign in it.
  const probe = spawnSync('zsh', ['-c', `source "${s.rc}"; print -r -- "$PATH"`], { encoding: 'utf8', env: { HOME: s.home, PATH: PROBE_PATH } });
  assert.ok(probe.stdout.split(':').includes(path.join(other, 'bin')), probe.stdout + probe.stderr);
});

test('the copy and the command are also installed correctly in a double-byte Chinese locale', () => {
  const s = sourceTree();
  const { code, out } = s.install([...FIRST, 'y'], [], { LANG: 'zh_CN.GBK', LC_ALL: 'zh_CN.GBK' });
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /unexpected EOF|unbound variable|syntax error/);
  assert.ok(fs.existsSync(path.join(s.dataDir, 'app', 'src', 'index.ts')));
  assert.match(fs.readFileSync(s.rc, 'utf8'), /export PATH="\$HOME\/\.lark-agent\/bin:\$PATH"/);
  assert.equal(s.agent(['status']).code, 1, 'the installed command runs');
});

// ---------- findings of the review of the installed copy ----------

test('an app directory that is somebody else\'s is never replaced', () => {
  for (const flags of [[], ['--yes']]) {
    const s = sourceTree();
    fs.mkdirSync(path.join(s.dataDir, 'app', 'src'), { recursive: true });
    fs.writeFileSync(path.join(s.dataDir, 'app', 'src', 'main.py'), 'their program');
    const { code, out } = s.install([...FIRST, 'y'], flags, { LARK_APP_ID: 'cli_abc123def', LARK_APP_SECRET: SECRET });
    assert.equal(code, 1, out);
    assert.match(out, /不能覆盖/);
    assert.equal(fs.readFileSync(path.join(s.dataDir, 'app', 'src', 'main.py'), 'utf8'), 'their program');
    assert.equal(fs.existsSync(s.envFile), false, 'stopped before anything was written');
  }
});

test('a second data directory does not put a second lark-agent on PATH', () => {
  const s = sourceTree();
  assert.equal(s.install([...FIRST, 'y']).code, 0);
  const second = path.join(s.home, 'second-bot');
  // No PATH question this time: the answers end with the allow-list.
  const { code, out } = s.install(['cli_abc123def', SECRET, 'ou_owner123', '', '', ''], ['--home', second]);
  assert.equal(code, 0, out);
  assert.equal(fs.readFileSync(s.rc, 'utf8').match(/export PATH=/g)?.length, 1, 'still only the first one');
  assert.match(out, /已经有另一个数据目录的 lark-agent/);
  assert.ok(out.includes(`${path.join(second, 'bin', 'lark-agent')}`), 'and the full path of this one is given');
  assert.doesNotMatch(out, /新开一个终端后可以只写 lark-agent start/);
});

test('bash on macOS: the line goes into the startup file that is already in use, not into a new one that would hide it', { skip: process.platform !== 'darwin' }, () => {
  const s = sourceTree();
  fs.writeFileSync(path.join(s.home, '.profile'), 'export FROM_PROFILE=yes\n');
  assert.equal(s.install([...FIRST, 'y'], [], { SHELL: '/bin/bash' }).code, 0);
  assert.equal(fs.existsSync(path.join(s.home, '.bash_profile')), false);
  assert.match(fs.readFileSync(path.join(s.home, '.profile'), 'utf8'), /FROM_PROFILE=yes[\s\S]*lark-agent\/bin/);
});

test('a shell whose startup file this script does not know is left alone, and told so', () => {
  const s = sourceTree();
  const { code, out } = s.install(FIRST, [], { SHELL: '/opt/homebrew/bin/fish' });
  assert.equal(code, 0, out);
  assert.match(out, /不改它的启动文件/);
  assert.deepEqual(fs.readdirSync(s.home).filter((n) => n.startsWith('.') && n !== '.lark-agent'), []);
});

test('a data directory with a space in its path: files next to it that share the first word are not touched', () => {
  const s = sandbox(['claude']);
  const dataDir = path.join(s.home, 'my data');
  fs.writeFileSync(path.join(s.home, 'my'), 'a file of theirs');
  fs.writeFileSync(path.join(s.home, 'my.abcdef'), 'another');
  const { code, out } = s.run(['cli_abc123def', SECRET, 'ou_owner123', '', '', ''], ['--home', dataDir]);
  assert.equal(code, 0, out);
  assert.equal(fs.readFileSync(path.join(s.home, 'my'), 'utf8'), 'a file of theirs');
  assert.equal(fs.readFileSync(path.join(s.home, 'my.abcdef'), 'utf8'), 'another');
  assert.equal(fs.readdirSync(dataDir).filter((n) => n.includes('.tmp.')).length, 0);
});

test('someone who still has the former default directory is told what to do instead of quietly getting an empty setup', () => {
  const interactive = sandbox(['claude']);
  fs.mkdirSync(path.join(interactive.home, '.lark-connector'));
  fs.writeFileSync(path.join(interactive.home, '.lark-connector', '.env'), 'LARK_APP_ID=cli_old\n');
  const asked = interactive.run(['', 'cli_abc123def', SECRET, 'ou_owner123', '', '', '']);
  assert.equal(asked.code, 0, asked.out);
  assert.match(asked.out, /以前的数据目录/);
  assert.match(asked.out, /--home .*\.lark-connector/);
  assert.equal(assignments(interactive.envFile).LARK_APP_ID, 'cli_abc123def', 'the new default directory was used, as said');
  assert.equal(fs.readFileSync(path.join(interactive.home, '.lark-connector', '.env'), 'utf8'), 'LARK_APP_ID=cli_old\n', 'the old one is left alone');

  const unattended = sandbox(['claude']);
  fs.mkdirSync(path.join(unattended.home, '.lark-connector'));
  fs.writeFileSync(path.join(unattended.home, '.lark-connector', '.env'), 'LARK_APP_ID=cli_old\n');
  const refused = unattended.run([], ['--yes'], { LARK_APP_ID: 'cli_abc123def', LARK_APP_SECRET: SECRET });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /--home/);
  assert.equal(fs.existsSync(unattended.dataDir), false);
  // Saying which directory is meant is all it takes.
  assert.equal(unattended.run([], ['--yes', '--home', path.join(unattended.home, '.lark-connector')], { LARK_APP_SECRET: SECRET }).code, 0);
});

test('an upgrade keeps the old copy while a connector is running from it, and clears what a killed run left behind', () => {
  const s = sourceTree();
  assert.equal(s.install([...FIRST, 'n']).code, 0);
  fs.mkdirSync(path.join(s.dataDir, 'app.new.99999'));
  assert.equal(s.agent(['start']).code, 0);
  const pid = Number(JSON.parse(fs.readFileSync(path.join(s.dataDir, '.instance.lock'), 'utf8')).pid);
  try {
    const { code, out } = s.install(['', '', '', '', '', '', 'n']);
    assert.equal(code, 0, out);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'app.old', 'src', 'index.ts')), true, 'still there for the running instance');
    assert.equal(fs.existsSync(path.join(s.dataDir, 'app.new.99999')), false);
    assert.match(out, /正在运行[\s\S]*lark-agent restart/);
    const restarted = s.agent(['restart']);
    assert.equal(restarted.code, 0, restarted.out);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'app.old')), false, 'gone once nothing runs from it');
  } finally {
    s.agent(['stop']);
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    try { process.kill(Number(JSON.parse(fs.readFileSync(path.join(s.dataDir, '.instance.lock'), 'utf8')).pid), 'SIGKILL'); } catch { /* none */ }
  }
});
