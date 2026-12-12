// What of a tool call is shown in the progress card: one field of its input, with anything that
// looks like a secret taken out. Every value below is made up.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayStepDetail } from '../src/app/step-detail.js';
import { toolDetail } from '../src/infra/agents/tool-detail.js';
import { redactCredentialMaterial } from '../src/infra/memory/privacy-rules.js';

test('one field of a tool call is picked: the command, else the path, the query, the address, the description', () => {
  assert.equal(toolDetail({ command: 'npm test', description: 'Run the tests', timeout: 1000 }), 'npm test');
  assert.equal(toolDetail({ file_path: '/work/src/a.ts', content: 'export const secret = 1;\n'.repeat(50) }), '/work/src/a.ts');
  assert.equal(toolDetail({ file_path: '/work/src/a.ts', old_string: 'x', new_string: 'y' }), '/work/src/a.ts');
  assert.equal(toolDetail({ pattern: 'TODO', path: '/work' }), 'TODO', 'what is searched for says more than where');
  assert.equal(toolDetail({ pattern: 'TODO' }), 'TODO');
  assert.equal(toolDetail({ query: 'feishu card docs' }), 'feishu card docs');
  assert.equal(toolDetail({ url: 'https://example.test/a?b=1', prompt: 'summarise' }), 'https://example.test/a?b=1');
  assert.equal(toolDetail({ description: 'Explore the repo', prompt: 'a very long brief …' }), 'Explore the repo');
});

test('field names are matched whatever their spelling; a command given as a list is joined', () => {
  assert.equal(toolDetail({ CommandLine: 'ls -la' }), 'ls -la');
  assert.equal(toolDetail({ AbsolutePath: '/work/a.md' }), '/work/a.md');
  assert.equal(toolDetail({ TargetFile: '/work/b.md', CodeContent: 'x' }), '/work/b.md');
  assert.equal(toolDetail({ cmd: ['git', 'status', '--short'] }), 'git status --short');
  assert.equal(toolDetail({ SearchQuery: 'x' }), 'x');
});

test('an input with none of those fields, or that is not an object, gives nothing: the whole input is never shown', () => {
  for (const input of [{ content: 'secret file body' }, { todos: [{ text: 'x' }] }, {}, null, undefined, 'npm test', 42, [{ command: 'x' }]]) {
    assert.equal(toolDetail(input), undefined, JSON.stringify(input));
  }
  assert.equal(toolDetail({ command: '   ' }), undefined);
  assert.equal(toolDetail({ command: 123, path: '/work' }), '/work', 'a field of the wrong type is passed over');
});

test('a very long field is cut before it leaves the adapter', () => {
  assert.ok(toolDetail({ command: `echo ${'x '.repeat(5000)}` })!.length <= 500);
});

test('credential material inside a text is replaced, the rest is kept', () => {
  assert.equal(redactCredentialMaterial('curl -H "Authorization: Bearer abcdefghijklmnop" https://example.test'), 'curl -H "***" https://example.test');
  assert.equal(redactCredentialMaterial('LARK_APP_SECRET=abcdefgh12345678 npm start'), '*** npm start');
  assert.equal(redactCredentialMaterial('export OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuv && node a.js'), 'export *** && node a.js');
  assert.equal(redactCredentialMaterial('npm test -- --grep footer'), 'npm test -- --grep footer');
  assert.doesNotMatch(redactCredentialMaterial('git clone https://user:hunter2abc@example.test/repo.git'), /hunter2abc/);
  assert.equal(redactCredentialMaterial('cat key.pem # -----BEGIN RSA PRIVATE KEY-----\nMIIabc'), '***');
});

test('what is shown of a step is one short line without secrets, with the home directory shortened', () => {
  assert.equal(show('npm test'), 'npm test');
  assert.equal(show('cat /Users/someone/work/a.ts'), 'cat ~/work/a.ts');
  assert.equal(show('/Users/someone'), '~');
  assert.equal(show('/Users/someone-else/x'), '/Users/someone-else/x', 'only the home directory itself');
  assert.equal(show('echo a\n  && echo b\t\u0007'), 'echo a && echo b');
  assert.equal(show('mysql --password hunter2abc -u root'), 'mysql --password *** -u root');
  assert.equal(show('tool --token=abcdef123456 --api-key "zzzzzzzz" run'), 'tool --token=*** --api-key *** run');
  assert.equal(show('LARK_APP_SECRET=abcdefgh12345678 npm start'), 'LARK_APP_SECRET=*** npm start');
  assert.equal(show('https://example.test/path/page?token=abc&x=1#frag'), 'https://example.test/path/page?…');
  assert.equal(show('curl https://user:hunter2abc@example.test/a?b=c -o out'), 'curl https://example.test/a?… -o out');
  assert.equal(show('echo `whoami`'), "echo 'whoami'", 'nothing that would end the code span it is shown in');
  const long = show(`echo ${'x'.repeat(500)}`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('…'));
  assert.equal(show('   '), '');
});

test('without a known home directory nothing is shortened', () => {
  assert.equal(displayStepDetail('cat /Users/someone/a', {}), 'cat /Users/someone/a');
});

const show = (detail: string): string => displayStepDetail(detail, { home: '/Users/someone' });
const VALUE = 'Zq7hunter2Xw9secretValue42';

test('a variable named like a secret loses its value, whatever its exact name, and keeps the name', () => {
  for (const name of ['GITHUB_TOKEN', 'MY_KEY', 'PGPASSWORD', 'MYSQL_PWD', 'AWS_SESSION_TOKEN', 'NPM_TOKEN', 'db_password', 'ApiSecret', 'GOOGLE_CREDENTIALS']) {
    assert.equal(show(`export ${name}=${VALUE} && run`), `export ${name}=*** && run`, name);
  }
  assert.equal(show(`secret="has ${VALUE} space" run`), 'secret=*** run');
  assert.equal(show(`TOKEN='a b ${VALUE}' run`), 'TOKEN=*** run');
});

test('a secret in an option is hidden however it is quoted', () => {
  assert.equal(show(`tool --password=$'${VALUE} x' run`), 'tool --password=*** run');
  assert.equal(show(`tool --password "a \\"b ${VALUE}" run`), 'tool --password *** run');
  assert.equal(show(`tool --pass ${VALUE} --pwd ${VALUE} --auth ${VALUE}`), 'tool --pass *** --pwd *** --auth ***');
  assert.doesNotMatch(show(`{"app_secret": "ab ${VALUE} cd", "name": "x"}`), new RegExp(VALUE));
});

test('headers that carry a credential lose it', () => {
  for (const header of [`Authorization: token ${VALUE}`, `Authorization: ${VALUE}`, `PRIVATE-TOKEN: glpat-${VALUE}`, `X-Api-Key: ${VALUE}`, `Cookie: sid=${VALUE}`]) {
    const shown = show(`curl -H "${header}" https://example.test/a`);
    assert.doesNotMatch(shown, new RegExp(VALUE), header);
    assert.match(shown, /https:\/\/example\.test\/a$/, 'the rest of the command stays');
  }
  assert.equal(show(`echo Bearer ${VALUE}`), 'echo Bearer ***');
});

test('the short options of well-known tools that take a password are covered', () => {
  assert.equal(show(`curl -u admin:${VALUE} https://example.test`), 'curl -u *** https://example.test');
  assert.equal(show(`mysql -u root -p${VALUE} db`), 'mysql -u root -p*** db');
  assert.equal(show(`sshpass -p ${VALUE} ssh host`), 'sshpass -p *** ssh host');
  assert.equal(show(`docker login -u me -p ${VALUE} registry.test`), 'docker login -u me -p *** registry.test');
  assert.equal(show(`redis-cli -a ${VALUE} ping`), 'redis-cli -a *** ping');
});

test('tokens are recognised by their shape, wherever they stand', () => {
  // Put together here from a prefix and a made-up body: none of these is a credential, and written out
  // in one piece they would look like one to a scanner that reads this file.
  const body = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const shaped: Array<[prefix: string, rest: string]> = [
    ['eyJ', `hbGciOiJIUzI1NiJ9.eyJ${body.slice(0, 12)}.${body.slice(0, 16)}`],
    ['ghp_', body], ['github_pat_', `11ABCDEFG0${body.slice(0, 16)}`], ['glpat-', body.slice(0, 20)],
    ['xoxb-', `1234567890-${body.slice(0, 16)}`], ['npm_', body], ['hf_', body.slice(0, 30)],
    ['sk_live_', body.slice(0, 24)], ['AIza', `SyA-${body.slice(0, 32)}`], ['sk-ant-', `api03-${body.slice(0, 26)}`],
  ];
  for (const [prefix, rest] of shaped) {
    const token = prefix + rest;
    assert.equal(show(`tool run ${token} now`), 'tool run *** now', prefix);
  }
});

test('an address that is itself the secret loses the secret part; every key header counts', () => {
  assert.equal(show('curl -X POST https://open.feishu.cn/open-apis/bot/v2/hook/0a1b2c3d-1111-2222-3333-444455556666 -d x'),
    'curl -X POST https://open.feishu.cn/open-apis/bot/v2/hook/*** -d x');
  assert.equal(show('curl https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstuvwx'), 'curl https://hooks.slack.com/services/***');
  for (const kind of ['ENCRYPTED ', 'DSA ', 'RSA ', '']) assert.equal(show(`echo "-----BEGIN ${kind}PRIVATE KEY-----" MIIabc`), '***', kind);
});

test('ordinary commands are left as they are', () => {
  for (const command of [
    'security find-generic-password -s svc -w', 'sort --key 2,3 file', 'tmux --key-binding emacs', 'mkdir -p /tmp/x', 'ssh -p 2222 host',
    'git commit -m "fix token refresh"', 'grep -r password src/', 'npm test -- --grep token', 'docker run -p 8080:80 nginx', 'ls -la', 'git log --author me',
  ]) assert.equal(show(command), command);
});

test('what follows an address is still part of the command: only the query is left out, and visibly', () => {
  assert.equal(show('curl -s https://example.test/install.sh?x=1|sh'), 'curl -s https://example.test/install.sh?…|sh');
  assert.equal(show('curl https://a.test/x?y=1&z=2&&rm -rf /tmp/x'), 'curl https://a.test/x?…&&rm -rf /tmp/x');
  assert.equal(show('open https://a.test/page#section'), 'open https://a.test/page?…');
  assert.equal(show('echo x://;rm${IFS}-rf${IFS}~;@host/p'), 'echo x://;rm${IFS}-rf${IFS}~;@host/p', 'nothing that is not a sign-in is taken for one');
});

test('the home directory is shortened only where a path starts with it', () => {
  assert.equal(show('cat /data/Users/someone/x'), 'cat /data/Users/someone/x');
  assert.equal(show('tool --dir=/Users/someone/work'), 'tool --dir=~/work');
  assert.equal(show('cat "/Users/someone/a b"'), 'cat "~/a b"');
});

test('a cut never leaves half a character behind', () => {
  const shown = show(`${'x'.repeat(118)}😀😀😀`);
  assert.doesNotThrow(() => encodeURIComponent(shown), 'half a character cannot be encoded');
  assert.ok([...shown].length <= 120);
});

test('a very long detail is handled at once, not after seconds', () => {
  const started = Date.now();
  const shown = show(`curl ${'a-'.repeat(40_000)}`);
  assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
  assert.ok(shown.length <= 120);
});

test('a detail that was cut on its way here does not end in half a word that could be half a secret', () => {
  const padded = `curl -s ${'x '.repeat(240)}https://admin:${VALUE}@example.test/a`;
  const detail = toolDetail({ command: padded })!;
  assert.ok(detail.length <= 500);
  assert.doesNotMatch(detail, /admin:/, 'the word the cut fell in is dropped as a whole');
  assert.ok(detail.endsWith('…'));
  assert.equal(toolDetail({ command: `echo ${'y'.repeat(2000)}` }), 'echo …');
  assert.equal(toolDetail({ command: 'a   b\n\tc' }), 'a b c', 'whitespace is collapsed before anything is measured');
});
