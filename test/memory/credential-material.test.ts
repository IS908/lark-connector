// What counts as credential material: the lines that are kept out of stored memory and out of the
// conversation buffer on disk. Every value below is made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectCredentialMaterial, filterCredentialMaterial } from '../../src/infra/memory/privacy-rules.js';

const detected = (text: string): boolean => detectCredentialMaterial(text).length > 0;

test('the forms the reference already caught are still caught', () => {
  for (const text of [
    'password: hunter2-very-secret',
    'Authorization: Bearer abcdefghijklmnop',
    'ghp_abcdefghijklmnopqrstuvwxyz0123',
    'AKIAABCDEFGHIJKLMNOP',
    '-----BEGIN RSA PRIVATE KEY-----',
    '-----BEGIN ENCRYPTED PRIVATE KEY-----',
    '-----BEGIN DSA PRIVATE KEY-----',
  ]) assert.equal(detected(text), true, text);
});

test('a secret named in Chinese, or under a compound or upper-case name, is caught', () => {
  for (const text of [
    '密码是 hunter2-very-secret',
    '我的密码：Abc123!@#xyz',
    '登录口令为 qwerty123456',
    'LARK_APP_SECRET=abcdefgh12345678',
    'export OPENAI_API_KEY=sk-proj-abcdefghijklmnop',
    'app_secret: abcdefgh12345678',
    'client-secret = "abcdefgh12345678"',
    '{"access_token":"abcdefgh12345678","expires_in":7200}',
    'DB_PASSWORD=correct-horse-battery',
  ]) assert.equal(detected(text), true, text);
});

test('provider keys, credentials inside a URL and cookies are caught', () => {
  for (const text of [
    'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
    'the key is sk-proj-abcdefghijklmnopqrstuvwxyz0123',
    'postgres://admin:s3cretpass@db.example.test:5432/app',
    'https://user:hunter2abc@example.test/repo.git',
    'cookie: session=abcdefgh12345678; path=/',
    'Set-Cookie: sid=abcdefgh12345678',
  ]) assert.equal(detected(text), true, text);
});

test('ordinary talk about passwords, tokens and keys is not credential material', () => {
  for (const text of [
    '密码是不是过期了',
    '我忘了密码怎么办',
    '密码是什么时候改的',
    '这一轮的 token 用量是 28.3k',
    'token: 28.3k',
    'LARK_AGENT_SANDBOX=workspace-write',
    'LARK_MAX_SEARCH_RESULTS=2',
    '用 scikit-learn 的 sk-learn 接口',
    '文档在 https://example.test/docs/a:b@c 这个路径下',
    '访问 https://open.feishu.cn/app 建一个应用',
    'the api key rotation policy is described in the wiki',
    'session cookies are cleared on logout',
    '把数据目录从 ~/.lark-connector 改成了 ~/.lark-agent',
  ]) assert.equal(detected(text), false, text);
});

test('only the lines that hold credential material are dropped', () => {
  const kept = filterCredentialMaterial('部署步骤\nLARK_APP_SECRET=abcdefgh12345678\n密码是 hunter2-very-secret\n周五上线');
  assert.equal(kept.content, '部署步骤\n周五上线');
});
