import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { MemoryStore } from '../../src/infra/memory/file.js';
import { searchTerms } from '../../src/infra/memory/search-terms.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const tmpRoot = (name: string): string => fs.mkdtempSync(path.join(os.tmpdir(), `memory-search-${name}-`));

/** Writes a summary file the way the store names them, last modified `ageDays` ago. */
function episode(root: string, chatId: string, name: string, content: string, ageDays: number): void {
  const dir = path.join(root, 'episodes', chatId);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, content);
  const when = new Date(Date.now() - ageDays * DAY_MS);
  fs.utimesSync(file, when, when);
}

function skill(root: string, name: string, description: string): void {
  const dir = path.join(root, 'skills');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.md`), `# ${name}\n${description}\n\nsteps`);
}

test('a Chinese sentence without spaces is cut into two-character terms; Latin text into words', () => {
  const terms = searchTerms('定时任务报告的角标为什么没有模型信息，lark-connector 的 /compact 呢');
  for (const expected of ['定时', '任务', '报告', '角标', '模型', '信息', 'lark', 'connector', 'compact']) {
    assert.ok(terms.includes(expected), `missing ${expected} in ${terms.join(' ')}`);
  }
});

test('function words add no terms', () => {
  const terms = searchTerms('这是我的 and the 吗');
  assert.deepEqual(terms, []);
});

test('terms are lower case and listed once', () => {
  assert.deepEqual(searchTerms('Deploy deploy DEPLOY 部署部署'), ['deploy', '部署']);
});

test('an old summary that matches a Chinese question is found, ahead of a recent unrelated one', async () => {
  const root = tmpRoot('old-match');
  episode(root, 'oc_1', 'old', '讨论了定时任务报告的角标：决定在角标里显示模型信息和上下文占用。', 90);
  episode(root, 'oc_1', 'recent', '用户询问了周末的天气，机器人回答了晴天。', 1);

  const found = await new MemoryStore(root).searchEpisodes('角标里的模型信息是怎么定的', { chatId: 'oc_1' });

  assert.deepEqual(found.map((e) => e.id), ['old.md', 'recent.md']);
  assert.ok(found[0]!.score! >= 0.3, `score ${found[0]!.score}`);
});

test('an old summary that does not match stays below the injection threshold', async () => {
  const root = tmpRoot('old-miss');
  episode(root, 'oc_1', 'old', '用户询问了周末的天气，机器人回答了晴天。', 90);

  const found = await new MemoryStore(root).searchEpisodes('角标里的模型信息是怎么定的', { chatId: 'oc_1' });

  assert.equal(found.length, 1);
  assert.ok(found[0]!.score! < 0.3, `score ${found[0]!.score}`);
});

test('a recent summary is still brought along when nothing matches', async () => {
  const root = tmpRoot('recent');
  episode(root, 'oc_1', 'recent', '用户询问了周末的天气，机器人回答了晴天。', 2);

  const found = await new MemoryStore(root).searchEpisodes('继续', { chatId: 'oc_1' });

  assert.equal(found.length, 1);
  assert.ok(found[0]!.score! >= 0.3, `score ${found[0]!.score}`);
});

test('the whole summary is searched, not only its first lines', async () => {
  const root = tmpRoot('whole');
  episode(root, 'oc_1', 'old', ['第一行', '第二行', '第三行', '第四行', '最后决定把数据目录改成隐藏目录。'].join('\n'), 90);

  const found = await new MemoryStore(root).searchEpisodes('数据目录', { chatId: 'oc_1' });

  assert.ok(found[0]!.score! >= 0.3, `score ${found[0]!.score}`);
});

test('a term that few summaries contain counts for more than one they all contain', async () => {
  const root = tmpRoot('rare');
  episode(root, 'oc_1', 'common-only', '这次讨论了项目的进度，项目按计划进行。', 90);
  episode(root, 'oc_1', 'rare', '这次讨论了项目的沙箱配置。', 91);
  episode(root, 'oc_1', 'other', '这次讨论了项目的文档。', 92);

  const found = await new MemoryStore(root).searchEpisodes('项目沙箱', { chatId: 'oc_1' });

  assert.equal(found[0]!.id, 'rare.md');
});

test('a skill is found by a Chinese question about what it describes', async () => {
  const root = tmpRoot('skill');
  skill(root, 'release-notes', '整理发布说明：从提交记录生成更新日志');
  skill(root, 'weather', '查询天气预报');

  const found = await new MemoryStore(root).searchSkills('帮我整理一下这次的发布说明');

  assert.deepEqual(found.map((s) => s.name), ['release-notes']);
  assert.ok(found[0]!.score! >= 0.3, `score ${found[0]!.score}`);
});

test('a skill that shares only a function word with the question is not returned', async () => {
  const root = tmpRoot('skill-miss');
  skill(root, 'weather', '查询我的天气预报');

  assert.deepEqual(await new MemoryStore(root).searchSkills('我的发布说明在哪'), []);
});
