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

test('words of the question that no summary contains do not push a matching summary out', async () => {
  for (const question of ['角标的颜色', '上次角标的结论是什么', '角标那件事后来怎么样了，我想跟同事同步一下进展']) {
    const root = tmpRoot('diluted');
    episode(root, 'oc_1', 'old', '讨论了定时任务报告的角标：决定在角标里显示模型信息和上下文占用。', 40);
    episode(root, 'oc_1', 'recent-1', '用户询问了周末的天气，机器人回答了晴天。', 1);
    episode(root, 'oc_1', 'recent-2', '帮用户订了周五的会议室。', 2);

    const found = await new MemoryStore(root).searchEpisodes(question, { chatId: 'oc_1' });

    assert.equal(found[0]!.id, 'old.md', question);
  }
});

test('a long question that shares two terms with the only summary still brings it in', async () => {
  const root = tmpRoot('long-question');
  episode(root, 'oc_1', 'old', '把数据目录从 ~/.lark-connector 改成了 ~/.lark-agent。', 60);

  const found = await new MemoryStore(root).searchEpisodes('上次说的数据目录是哪个路径来着？我想备份一下', { chatId: 'oc_1' });

  assert.ok(found[0]!.score! >= 0.3, `score ${found[0]!.score}`);
});

test('a summary that matches always ranks above one that does not, however recent that one is', async () => {
  const root = tmpRoot('order');
  episode(root, 'oc_1', 'old-weak', '讨论了沙箱配置和很多别的事情：权限、目录、日志、定时任务、记忆、卡片、角标、模型。', 300);
  episode(root, 'oc_1', 'today', '用户询问了周末的天气，机器人回答了晴天。', 0);

  const found = await new MemoryStore(root).searchEpisodes('沙箱', { chatId: 'oc_1' });

  assert.deepEqual(found.map((e) => e.id), ['old-weak.md', 'today.md']);
  assert.ok(found[0]!.score! > 1 && found[1]!.score! <= 1, `${found[0]!.score} / ${found[1]!.score}`);
});

test('a question none of whose words any summary contains matches nothing: only what is recent comes along', async () => {
  const root = tmpRoot('nothing');
  episode(root, 'oc_1', 'old', '讨论了定时任务报告的角标。', 90);
  episode(root, 'oc_1', 'recent', '帮用户订了周五的会议室。', 3);

  const found = await new MemoryStore(root).searchEpisodes('火星探测器的轨道参数', { chatId: 'oc_1' });

  assert.deepEqual(found.map((e) => [e.id, e.score! >= 0.3]), [['recent.md', true], ['old.md', false]]);
});

test('a skill is found by a long question that contains its words among many others', async () => {
  const root = tmpRoot('skill-long');
  skill(root, 'release-notes', '整理发布说明：从提交记录生成更新日志');
  skill(root, 'weather', '查询天气预报');

  const found = await new MemoryStore(root).searchSkills('我们下周二要上线新版本，老板让我今天下班前把这次的发布说明整理出来发到群里，你能帮忙吗');

  assert.deepEqual(found.map((s) => s.name), ['release-notes']);
});

test('very common words are not what a summary is found by', () => {
  assert.deepEqual(searchTerms('上次那个问题现在怎么样了'), []);
});
