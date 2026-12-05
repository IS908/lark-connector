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
    const result = spawnSync('bash', [path.join(REPO, 'install.sh'), '--skip-deps', '--skip-doctor', ...flags], {
      cwd: REPO, input: answers.map((a) => `${a}\n`).join(''), encoding: 'utf8', timeout: 30_000,
      // A UTF-8 locale, as in a real terminal: the shell must not read the Chinese text after a variable as part of its name.
      env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8', ...env },
    });
    return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
  };
  const dataDir = path.join(home, '.lark-connector');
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
  const viaRelative = spawnSync('bash', [path.join(path.basename(REPO), 'install.sh'), '--skip-deps', '--skip-doctor'], {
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
