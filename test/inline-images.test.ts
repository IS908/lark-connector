import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { inlineImageResolver, MAX_INLINE_IMAGES } from '../src/infra/actions/inline-images.js';

function layout() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'inline-images-'));
  const at = (...parts: string[]): string => path.join(home, ...parts);
  const put = (...parts: string[]): string => { const p = at(...parts); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'PNG'); return p; };
  const staging = at('outbox');
  const resolve = inlineImageResolver({ protectedPaths: [at('.env'), at('sessions'), staging], chatAreas: [at('inbox'), at('turns'), at('workdir')], stagingDir: staging });
  const own = { cwd: at('workdir', 'oc_1'), ownDirs: [at('workdir', 'oc_1'), at('turns', 'turn-1')] };
  fs.mkdirSync(own.cwd, { recursive: true });
  return { at, put, staging, resolve, own };
}

test('an image in the turn\'s own directory is copied for the upload under its own name; the copy goes away on cleanup', async () => {
  const { put, staging, resolve, own } = layout();
  const chart = put('workdir', 'oc_1', 'chart.png');
  put('workdir', 'oc_1', 'sub', 'rel.jpg');
  const resolved = await resolve(`Intro\n\n![PE](${chart})\n\n![rel](sub/rel.jpg)\n\n![PE again](${chart})`, own);
  assert.deepEqual(resolved.problems, []);
  assert.deepEqual(resolved.images.map((i) => i.target), [chart, 'sub/rel.jpg']);
  for (const image of resolved.images) {
    assert.ok(image.path && image.path.startsWith(staging + path.sep), 'what is uploaded is the copy');
    assert.equal(fs.readFileSync(image.path, 'utf8'), 'PNG');
  }
  assert.deepEqual(resolved.images.map((i) => path.basename(i.path!)), ['chart.png', 'rel.jpg']);
  await resolved.cleanup();
  assert.deepEqual(fs.readdirSync(staging), []);
});

test('nothing is sent this way that send_message would refuse, and only from the turn\'s own directories: not another chat\'s file, the connector\'s state, a hard link, a missing file, a file elsewhere on the machine', async () => {
  const { at, put, staging, resolve, own } = layout();
  const foreign = put('workdir', 'oc_2', 'theirs.png');
  const job = put('workdir', '_jobs', 'daily', 'out.png');
  const state = put('sessions', 'shot.png');
  const mine = put('workdir', 'oc_1', 'mine.png');
  const linked = at('workdir', 'oc_1', 'linked.png');
  fs.linkSync(put('workdir', 'oc_2', 'second-name.png'), linked);
  const sneaky = at('workdir', 'oc_1', 'sneaky.png');
  fs.symlinkSync(foreign, sneaky);
  // Not another chat's and not the connector's, but not the turn's either: the action would send it, an answer does not.
  const elsewhere = put('pictures', 'holiday.png');
  const text = [foreign, job, state, linked, sneaky, at('workdir', 'oc_1', 'nope.png'), elsewhere, mine].map((p) => `![x](${p})`).join('\n\n');
  const resolved = await resolve(text, own);
  assert.deepEqual(resolved.images.map((i) => Boolean(i.path)), [false, false, false, false, false, false, false, true]);
  assert.equal(resolved.problems.length, 7);
  assert.match(resolved.problems[6], /holiday\.png: .*not inside the working directory of this turn/);
  assert.match(resolved.problems[0], /theirs\.png: .*another conversation/);
  assert.match(resolved.problems[2], /shot\.png: .*connector itself/);
  assert.match(resolved.problems[3], /linked\.png: .*hard link/);
  assert.match(resolved.problems[4], /sneaky\.png: .*another conversation/);
  assert.match(resolved.problems[5], /nope\.png: File not found/);
  assert.equal(fs.readdirSync(staging).length, 1, 'only the one file that may be sent was copied');
  await resolved.cleanup();
});

test('only image files, by name, are read at all; an empty file is not sent', async () => {
  const { put, at, staging, resolve, own } = layout();
  const notes = put('workdir', 'oc_1', 'notes.md');
  const key = put('workdir', 'oc_1', 'id_rsa');
  const empty = at('workdir', 'oc_1', 'empty.png');
  fs.writeFileSync(empty, '');
  const upper = put('workdir', 'oc_1', 'SHOT.PNG');
  const resolved = await resolve(`![a](${notes}) ![b](${key}) ![c](${empty}) ![d](${upper})`, own);
  assert.deepEqual(resolved.images.map((i) => Boolean(i.path)), [false, false, false, true]);
  assert.match(resolved.problems[0], /notes\.md: not an image file/);
  assert.match(resolved.problems[1], /id_rsa: not an image file/);
  assert.match(resolved.problems[2], /empty\.png: the file is empty/);
  await resolved.cleanup();
  assert.deepEqual(fs.readdirSync(staging), []);
});

test(`at most ${MAX_INLINE_IMAGES} images per answer; an answer without any costs nothing`, async () => {
  const { put, resolve, own } = layout();
  const files = Array.from({ length: MAX_INLINE_IMAGES + 2 }, (_, i) => put('workdir', 'oc_1', `f${i}.png`));
  const resolved = await resolve(files.map((f) => `![x](${f})`).join('\n\n'), own);
  assert.equal(resolved.images.filter((i) => i.path).length, MAX_INLINE_IMAGES);
  assert.deepEqual(resolved.images.slice(MAX_INLINE_IMAGES).map((i) => i.path), [undefined, undefined]);
  assert.match(resolved.problems[0], /more than 10 images/);
  await resolved.cleanup();

  const none = await resolve('A table:\n\n| a | b |\n| --- | --- |\n| 1 | 2 |\n\n![web](https://example.com/x.png)', own);
  assert.deepEqual([none.images, none.problems], [[], []]);
});

test('a work directory outside the chat areas is the turn\'s own too: a project directory the chat was pointed at', async () => {
  const { at, put, resolve } = layout();
  const figure = put('projects', 'site', 'out', 'figure.png');
  put('projects', 'other', 'x.png');
  const resolved = await resolve(`![fig](out/figure.png) ![abs](${figure}) ![up](../other/x.png)`, { cwd: at('projects', 'site') });
  assert.deepEqual(resolved.images.map((i) => [i.target, Boolean(i.path)]), [['out/figure.png', true], [figure, true], ['../other/x.png', false]]);
  assert.match(resolved.problems[0], /x\.png: .*not inside the working directory of this turn/);
  await resolved.cleanup();
});

test('an image larger than Feishu takes is refused before it is copied aside', async () => {
  const { put, staging, resolve, own } = layout();
  const huge = put('workdir', 'oc_1', 'huge.png');
  fs.truncateSync(huge, 11 * 1024 * 1024);
  const resolved = await resolve(`![big](${huge})`, own);
  assert.deepEqual(resolved.images.map((i) => Boolean(i.path)), [false]);
  assert.match(resolved.problems.join(' '), /10 MB/);
  assert.deepEqual(fs.existsSync(staging) ? fs.readdirSync(staging) : [], [], 'nothing was copied');
});
