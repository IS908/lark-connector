import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { appConfig, loadConfig } from '../../src/config.js';
import { MemoryCredentialMaterialError, MemoryPathError, MemoryStore } from '../../src/infra/memory/file.js';
import { addL2Rule } from '../../src/infra/memory/privacy-rules.js';

const base = { LARK_APP_ID: 'cli_x', LARK_APP_SECRET: 's' };
const tmpRoot = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `memory-store-${name}-`));
const mode = (p: string): number => fs.statSync(p).mode & 0o777;

/** Every file and directory below `root`, relative, sorted. */
function tree(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort();
}

async function withConfig<T>(overrides: Partial<typeof appConfig>, run: () => Promise<T>): Promise<T> {
  const target = appConfig as unknown as Record<string, unknown>;
  const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, target[key]]));
  Object.assign(target, overrides);
  try {
    return await run();
  } finally {
    Object.assign(target, saved);
  }
}

test('defaults match the reference', () => {
  const c = loadConfig({ ...base, LARK_CONNECTOR_HOME: '/tmp/h', LARK_DEFAULT_AGENT: 'a1' }, ['a1']);
  assert.equal(c.minSearchScore, 0.3);
  assert.equal(c.maxSearchResults, 2);
  assert.equal(c.inactivityHours, 3);
  assert.equal(c.maxEpisodeBytes, 65536);
  assert.equal(c.maxEpisodeFilesPerScope, 200);
  assert.equal(c.maxEpisodeScopeBytes, 10485760);
  assert.equal(c.profileDistillationEnabled, false);
  assert.equal(c.profileDistillationMinEpisodes, 3);
  assert.equal(c.profileDistillationMaxEpisodes, 5);
  assert.equal(c.profileDistillationCooldownMs, 86400000);
  assert.equal(c.memoryDedupWindowMs, 1800000);
  assert.equal(c.memoryEnabled, true);
  assert.equal(c.memoryAgent, 'a1');
  assert.equal(c.memoryAgent, c.defaultAgent);
  assert.equal(c.memoriesDir, path.join(c.home, 'memories'));
  assert.equal(c.privacyRulesPath, path.join(c.home, 'privacy-rules.md'));
});

test('the process-wide config puts memory under the data directory', () => {
  assert.equal(appConfig.memoriesDir, path.join(appConfig.home, 'memories'));
  assert.equal(appConfig.privacyRulesPath, path.join(appConfig.home, 'privacy-rules.md'));
});

test('LARK_MIN_SEARCH_SCORE accepts a fraction and rejects values outside 0..1', () => {
  const score = (value: string): number => loadConfig({ ...base, LARK_MIN_SEARCH_SCORE: value }, []).minSearchScore;
  assert.equal(score('0.55'), 0.55);
  assert.equal(score('0'), 0);
  assert.equal(score('1'), 1);
  assert.equal(score('1.0'), 1);
  assert.equal(score('.5'), 0.5);
  assert.equal(score(' 0.25 '), 0.25);
  for (const bad of ['1.01', '-0.1', '2', 'abc', '0.3x', '1e-1', 'NaN', 'Infinity', '0x1', '0,3', '.', '1.']) {
    assert.throws(() => score(bad), /LARK_MIN_SEARCH_SCORE must be a number between 0 and 1/, `expected a rejection: ${bad}`);
  }
});

test('a rejected float never echoes the offending value', () => {
  try {
    loadConfig({ ...base, LARK_MIN_SEARCH_SCORE: 'sk-not-a-number-1234567890' }, []);
    assert.fail('expected throw');
  } catch (err) {
    assert.match(String(err), /LARK_MIN_SEARCH_SCORE/);
    assert.doesNotMatch(String(err), /sk-not-a-number/);
  }
});

test('memory integers are validated', () => {
  assert.throws(() => loadConfig({ ...base, LARK_MAX_SEARCH_RESULTS: '0' }, []), /LARK_MAX_SEARCH_RESULTS/);
  assert.throws(() => loadConfig({ ...base, LARK_INACTIVITY_HOURS: '0' }, []), /LARK_INACTIVITY_HOURS/);
  assert.throws(() => loadConfig({ ...base, LARK_MEMORY_DEDUP_WINDOW_MS: '-1' }, []), /LARK_MEMORY_DEDUP_WINDOW_MS/);
  assert.throws(() => loadConfig({ ...base, LARK_MEMORY_ENABLED: 'maybe' }, []), /LARK_MEMORY_ENABLED/);
  assert.equal(loadConfig({ ...base, LARK_MAX_EPISODE_BYTES: '0' }, []).maxEpisodeBytes, 0);
  assert.equal(loadConfig({ ...base, LARK_MEMORY_DEDUP_WINDOW_MS: '0' }, []).memoryDedupWindowMs, 0);
});

test('the store defaults to the configured memories directory', async () => {
  const root = tmpRoot('default-dir');
  await withConfig({ memoriesDir: root }, async () => {
    await new MemoryStore().saveProfile('ou_default_dir', 'likes tea', 'private');
  });
  assert.equal(fs.readFileSync(path.join(root, 'profiles', 'ou_default_dir', 'private.md'), 'utf8'), '- likes tea\n');
});

test('profile files are 0600 inside 0700 directories', async () => {
  const root = path.join(tmpRoot('modes'), 'memories');
  const store = new MemoryStore(root);
  await store.saveProfile('ou_modes', 'is an engineer', 'public');
  await store.saveProfile('ou_modes', 'prefers afternoon meetings', 'private');
  await store.saveProfile('ou_modes', 'rewritten', 'private', 'replace');
  const dir = path.join(root, 'profiles', 'ou_modes');
  assert.equal(mode(root), 0o700);
  assert.equal(mode(path.join(root, 'profiles')), 0o700);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(path.join(dir, 'public.md')), 0o600);
  assert.equal(mode(path.join(dir, 'private.md')), 0o600);

  const [line] = await store.listProfileLines('ou_modes', 'public');
  assert.equal(await store.removeProfileLine('ou_modes', 'public', line.hash), true);
  assert.equal(mode(path.join(dir, 'public.md')), 0o600);
});

test('a profile file that was readable by others is tightened on the next write', async () => {
  const root = tmpRoot('tighten');
  const dir = path.join(root, 'profiles', 'ou_loose');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'private.md'), '- old fact\n', { mode: 0o644 });
  fs.chmodSync(path.join(dir, 'private.md'), 0o644);
  await new MemoryStore(root).saveProfile('ou_loose', 'new fact', 'private');
  assert.equal(mode(path.join(dir, 'private.md')), 0o600);
  assert.equal(fs.readFileSync(path.join(dir, 'private.md'), 'utf8'), '- old fact\n- new fact\n');
});

test('episode, skill and migrated profile files are 0600 inside 0700 directories', async () => {
  const root = tmpRoot('modes-episodes');
  const store = new MemoryStore(root);
  await store.saveEpisode('chat', 'chat summary', { chatId: 'oc_modes' });
  await store.saveEpisode('thread', 'thread summary', { chatId: 'oc_modes', threadId: 'omt_modes' });
  await store.saveSkill('Deploy Steps', 'how to deploy', 'step one');
  const chatDir = path.join(root, 'episodes', 'oc_modes');
  const threadDir = path.join(chatDir, 'threads', 'omt_modes');
  for (const dir of [path.join(root, 'episodes'), chatDir, path.join(chatDir, 'threads'), threadDir, path.join(root, 'skills')]) {
    assert.equal(mode(dir), 0o700, dir);
  }
  const chatFile = fs.readdirSync(chatDir).find((name) => name.endsWith('.md'))!;
  assert.equal(mode(path.join(chatDir, chatFile)), 0o600);
  assert.equal(mode(path.join(threadDir, fs.readdirSync(threadDir)[0])), 0o600);
  assert.equal(mode(path.join(root, 'skills', 'deploy-steps.md')), 0o600);

  fs.mkdirSync(path.join(root, 'profiles'), { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles', 'ou_legacy.md'), '- public fact\n- 手机号 13800138000\n', { mode: 0o644 });
  await store.getProfile('ou_legacy', 'ou_legacy');
  assert.equal(mode(path.join(root, 'profiles', 'ou_legacy')), 0o700);
  assert.equal(mode(path.join(root, 'profiles', 'ou_legacy', 'public.md')), 0o600);
  assert.equal(mode(path.join(root, 'profiles', 'ou_legacy', 'private.md')), 0o600);
});

test('the privacy rules file is written 0600', async () => {
  const dir = path.join(tmpRoot('rules'), 'home');
  const file = path.join(dir, 'privacy-rules.md');
  await addL2Rule('项目代号 Phoenix', 'Always private', file);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(file), 0o600);
  fs.chmodSync(file, 0o644);
  await addL2Rule('客户 ACME Corp', 'Always private', file);
  assert.equal(mode(file), 0o600);
});

test('credential-looking content is refused', async () => {
  const root = tmpRoot('credentials');
  const store = new MemoryStore(root);
  const refused = (p: Promise<unknown>): Promise<void> => assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof MemoryCredentialMaterialError);
    assert.ok(err.blockedClasses.length > 0);
    assert.doesNotMatch(err.message, /sk-1234|ghp_|hunter2/);
    return true;
  });
  await refused(store.saveProfile('ou_c', 'api_key=sk-1234567890abcdefghijklmnop', 'private'));
  await refused(store.saveProfile('ou_c', '- fine line\n- password: hunter2hunter2', 'public'));
  await refused(store.saveProfile('ou_c', 'password=hunter2hunter2', 'private', 'replace'));
  await refused(store.saveEpisode('chat', 'Authorization: Bearer ' + 'ghp_' + '1234567890abcdefghijklmnopqrstuvwxyz', { chatId: 'oc_c' }));
  await refused(store.saveEpisode('thread', '-----BEGIN RSA PRIVATE KEY-----\nabc', { chatId: 'oc_c', threadId: 'omt_c' }));
  await refused(store.saveSkill('deploy', 'uses a stored token', 'access_token=token-1234567890abcdefghijklmnop'));
  assert.deepEqual(tree(root), [], 'nothing may be written when the content is refused');
});

test('an episode over LARK_MAX_EPISODE_BYTES is truncated with a marker; the scope is pruned by count and bytes, newest kept', async () => {
  const root = tmpRoot('episodes');
  const store = new MemoryStore(root);
  const chatDir = path.join(root, 'episodes', 'oc_prune');
  const bodies = (dir: string): string[] => fs.readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .sort();
  /** Pushes every existing episode of a scope further into the past so the next save is the newest. */
  const age = (dir: string): void => {
    for (const name of fs.readdirSync(dir).filter((n) => n.endsWith('.md'))) {
      const file = path.join(dir, name);
      const earlier = new Date(fs.statSync(file).mtimeMs - 60_000);
      fs.utimesSync(file, earlier, earlier);
    }
  };

  await withConfig({ maxEpisodeBytes: 64, maxEpisodeFilesPerScope: 200, maxEpisodeScopeBytes: 10_485_760 }, async () => {
    await store.saveEpisode('chat', `HEAD ${'x'.repeat(500)}`, { chatId: 'oc_cap' });
    const [body] = bodies(path.join(root, 'episodes', 'oc_cap'));
    assert.ok(Buffer.byteLength(body, 'utf8') <= 64, `capped episode is ${Buffer.byteLength(body, 'utf8')} bytes`);
    assert.ok(body.startsWith('HEAD '));
    assert.match(body, /\[truncated to 64 bytes\]/);

    await store.saveEpisode('chat', 'short enough', { chatId: 'oc_short' });
    assert.deepEqual(bodies(path.join(root, 'episodes', 'oc_short')), ['short enough']);
  });

  // By count: only the newest two survive; another scope is left alone.
  await withConfig({ maxEpisodeFilesPerScope: 2, maxEpisodeScopeBytes: 0 }, async () => {
    await store.saveEpisode('thread', 'thread keeps its own budget', { chatId: 'oc_prune', threadId: 'omt_other' });
    for (const text of ['episode 1', 'episode 2', 'episode 3', 'episode 4']) {
      age(chatDir);
      await store.saveEpisode('chat', text, { chatId: 'oc_prune' });
    }
    assert.deepEqual(bodies(chatDir), ['episode 3', 'episode 4']);
    assert.deepEqual(bodies(path.join(chatDir, 'threads', 'omt_other')), ['thread keeps its own budget']);
    assert.deepEqual((await store.listEpisodes('oc_prune')).map((episode) => episode.content), ['episode 3', 'episode 4']);
  });

  // By bytes: 10-byte episodes under a 25-byte budget leave the newest two.
  const bytesDir = path.join(root, 'episodes', 'oc_bytes');
  await withConfig({ maxEpisodeFilesPerScope: 0, maxEpisodeScopeBytes: 25 }, async () => {
    for (const text of ['aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc']) {
      if (fs.existsSync(bytesDir)) age(bytesDir);
      await store.saveEpisode('chat', text, { chatId: 'oc_bytes' });
    }
    assert.deepEqual(bodies(bytesDir), ['bbbbbbbbbb', 'cccccccccc']);
  });

  // The explicit sweep applies the same limits to every scope and reports what it removed.
  await withConfig({ maxEpisodeFilesPerScope: 200, maxEpisodeScopeBytes: 0 }, async () => {
    const removed = await store.pruneEpisodes({ maxFilesPerScope: 1 });
    assert.deepEqual(removed, { removedFiles: 2, removedBytes: 19 });
    assert.deepEqual(bodies(chatDir), ['episode 4']);
    assert.deepEqual(bodies(bytesDir), ['cccccccccc']);
  });
});

test('a public write that matches a private rule lands in private.md', async () => {
  const root = tmpRoot('private-rule');
  const rules = path.join(root, 'privacy-rules.md');
  await addL2Rule('项目代号 Phoenix', 'Always private', rules);
  const store = new MemoryStore(path.join(root, 'memories'));
  await withConfig({ privacyRulesPath: rules }, async () => {
    await store.saveProfile('ou_rule', '- works on TypeScript\n- 负责项目代号 Phoenix 的评估\n- 手机号 13800138000', 'public');
    const dir = path.join(root, 'memories', 'profiles', 'ou_rule');
    const pub = fs.readFileSync(path.join(dir, 'public.md'), 'utf8');
    const priv = fs.readFileSync(path.join(dir, 'private.md'), 'utf8');
    assert.equal(pub, '- works on TypeScript\n');
    assert.match(priv, /项目代号 Phoenix/);   // user rule
    assert.match(priv, /13800138000/);        // built-in rule
    assert.equal(mode(path.join(dir, 'private.md')), 0o600);

    // Someone else, and the owner in a public-only context, see the public line only.
    assert.equal(await store.getProfile('ou_rule', 'ou_other'), '- works on TypeScript');
    assert.equal(await store.getProfile('ou_rule', 'ou_rule', { includePrivate: false }), '- works on TypeScript');
    assert.match((await store.getProfile('ou_rule', 'ou_rule'))!, /Phoenix/);
  });
});

test('chat ids and user ids cannot escape the memories directory', async () => {
  const outer = tmpRoot('escape');
  const root = path.join(outer, 'memories');
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(outer, 'outside.md'), 'outside content\n');
  fs.mkdirSync(path.join(outer, 'outside-dir'));
  fs.writeFileSync(path.join(outer, 'outside-dir', 'public.md'), '- outside profile\n');
  fs.writeFileSync(path.join(outer, 'outside-dir', 'episode.md'), 'outside episode\n');
  const before = tree(outer);
  const store = new MemoryStore(root);

  const unsafe = ['../x', '..', '.', '../../outside-dir', 'a/b', 'a\\b', '/etc', 'ou_a\nb', 'ou_a\u0000b', 'a..b', '', '\u007f'];
  const refused = (p: Promise<unknown>, label: string): Promise<void> => assert.rejects(p, (err: unknown) => {
    assert.ok(err instanceof MemoryPathError, `${label}: expected MemoryPathError, got ${String(err)}`);
    return true;
  });

  for (const id of unsafe) {
    const label = JSON.stringify(id);
    await refused(store.saveProfile(id, 'a fact', 'private'), `saveProfile ${label}`);
    await refused(store.getProfile(id, id), `getProfile ${label}`);
    await refused(store.listProfileLines(id, 'public'), `listProfileLines ${label}`);
    await refused(store.removeProfileLine(id, 'public', 'deadbeef'), `removeProfileLine ${label}`);
    await refused(store.saveEpisode('chat', 'summary', { chatId: id }), `saveEpisode chat ${label}`);
    await refused(store.saveEpisode('thread', 'summary', { chatId: 'oc_ok', threadId: id || '..' }), `saveEpisode thread ${label}`);
    await refused(store.deleteEpisodes(id, ['x.md']), `deleteEpisodes chat ${label}`);
    await refused(store.deleteEpisodes('oc_ok', [id]), `deleteEpisodes id ${label}`);
    assert.deepEqual(await store.listEpisodes(id), [], `listEpisodes ${label}`);
    assert.deepEqual(await store.listEpisodes('oc_ok', id || '..'), [], `listEpisodes thread ${label}`);
    assert.deepEqual(await store.searchEpisodes('outside episode', { chatId: id || '..' }), [], `searchEpisodes ${label}`);
    assert.deepEqual(await store.searchEpisodes('outside episode', { chatId: 'oc_ok', threadId: id || '..' }), [], `searchEpisodes thread ${label}`);
  }

  // Reads through a traversal id must not surface files outside the directory either.
  await refused(store.getProfile('../../outside-dir', '../../outside-dir'), 'outside profile read');
  assert.deepEqual(await store.listEpisodes('../../outside-dir'), []);
  assert.deepEqual(await store.listEpisodes('..', '..'), []);

  assert.deepEqual(tree(outer), before, 'nothing may be created, changed or removed outside or inside the directory');
  assert.equal(fs.readFileSync(path.join(outer, 'outside.md'), 'utf8'), 'outside content\n');

  // Ordinary ids, including the synthetic document-comment chat id, still work.
  await store.saveProfile('ou_7dbb8e4cc91c6dff', 'a fact', 'private');
  await store.saveEpisode('chat', 'doc summary', { chatId: 'doc:doxcnAbC123' });
  await store.saveEpisode('thread', 'thread summary', { chatId: 'oc_ok', threadId: 'omt_1a2b' });
  assert.equal((await store.listEpisodes('doc:doxcnAbC123')).length, 1);
  assert.equal((await store.listEpisodes('oc_ok', 'omt_1a2b')).length, 1);
  assert.equal(await store.getProfile('ou_7dbb8e4cc91c6dff', 'ou_7dbb8e4cc91c6dff'), '- a fact');
});

test('a tier that is not public or private is refused at runtime', async () => {
  const root = tmpRoot('tier');
  const store = new MemoryStore(root);
  for (const tier of ['../../escape', 'PUBLIC', '', 'public.md'] as unknown as Array<'public' | 'private'>) {
    await assert.rejects(store.saveProfile('ou_tier', 'a fact', tier), MemoryPathError);
    await assert.rejects(store.listProfileLines('ou_tier', tier), MemoryPathError);
    await assert.rejects(store.removeProfileLine('ou_tier', tier, 'deadbeef'), MemoryPathError);
  }
  assert.deepEqual(tree(root), []);
});

test('a skill name cannot place a file outside the skills directory', async () => {
  const root = tmpRoot('skill-escape');
  const store = new MemoryStore(root);
  await store.saveSkill('../../Escape Me', 'description', 'body');
  assert.deepEqual(tree(root), ['skills', 'skills/-escape-me.md']);
});
