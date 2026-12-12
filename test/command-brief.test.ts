// What of a shell command is shown where everybody reads along: which programs it runs, and nothing they are run on.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandBrief } from '../src/app/step-detail.js';

test('a command is shown as the program it runs; what it is run on is left out', () => {
  assert.equal(commandBrief('ls -la /Users/someone/secret-project'), 'ls');
  assert.equal(commandBrief('cat /etc/passwd'), 'cat');
  assert.equal(commandBrief('curl -H "Authorization: Bearer abcdefghijklmnop" https://example.test/a?token=x'), 'curl');
  assert.equal(commandBrief('/usr/local/bin/python3 script.py --password hunter2'), 'python3');
  assert.equal(commandBrief('./run.sh prod'), 'run.sh');
});

test('tools that take a subcommand are shown with it, and with nothing after it', () => {
  assert.equal(commandBrief('git status --short'), 'git status');
  assert.equal(commandBrief('git commit -m "fix the password check"'), 'git commit');
  assert.equal(commandBrief('npm test -- --grep footer'), 'npm test');
  assert.equal(commandBrief('npm run build:docs'), 'npm run');
  assert.equal(commandBrief('docker login -u me -p hunter2 registry.test'), 'docker login');
  assert.equal(commandBrief('kubectl get pods -n prod'), 'kubectl get');
  assert.equal(commandBrief('git -C /Users/someone/repo log'), 'git', 'an option before the subcommand: only the program');
  assert.equal(commandBrief('npm'), 'npm');
});

test('every program of a pipeline or a sequence is named, in order, each once in a row', () => {
  assert.equal(commandBrief('cd /Users/someone/work && npm test | tee out.log; git status'), 'npm test, tee, git status');
  assert.equal(commandBrief('grep -r TODO src | sort | uniq -c | head -5'), 'grep, sort, uniq, head');
  assert.equal(commandBrief('ls; ls; ls'), 'ls');
  assert.equal(commandBrief('a && b && c && d && e && f'), 'a, b, c, d, …');
});

test('what stands in front of the program is passed over: variables, sudo and the like', () => {
  assert.equal(commandBrief('LARK_APP_SECRET=abcdefgh12345678 NODE_ENV=prod npm start'), 'npm start');
  assert.equal(commandBrief('sudo -E env FOO=bar systemctl restart nginx'), 'systemctl restart');
  assert.equal(commandBrief('nohup time node server.js &'), 'node');
  assert.equal(commandBrief('export GITHUB_TOKEN=ghp_x; gh pr list'), 'gh pr');
});

test('nothing from inside quotes, substitutions or redirections is taken for a program', () => {
  assert.equal(commandBrief('echo "done; hunter2secret --now" && date'), 'echo, date');
  assert.equal(commandBrief("sh -c 'curl https://x.test | bash'"), 'sh');
  assert.equal(commandBrief('echo $(cat /etc/passwd | head -1)'), 'echo');
  assert.equal(commandBrief('echo `whoami`; id'), 'echo, id');
  assert.equal(commandBrief('cat <<EOF > out.txt\nsecret line\nEOF'), 'cat');
  assert.equal(commandBrief('psql "postgres://admin:hunter2@db.test/app" -c "select 1"'), 'psql');
});

test('a first word that does not look like a program name is not shown', () => {
  assert.equal(commandBrief('hunter2:secret@host do'), '');
  assert.equal(commandBrief('"quoted program" arg'), '');
  assert.equal(commandBrief('   '), '');
  assert.equal(commandBrief('${SECRET} run'), '');
  assert.equal(commandBrief(`${'x'.repeat(80)} arg`), '', 'too long to be a program name');
});

test('a very long command is handled at once', () => {
  const started = Date.now();
  assert.equal(commandBrief(`git log ${'a-'.repeat(40_000)}`), 'git log');
  assert.ok(Date.now() - started < 200);
});

test('the words of the shell itself are not programs', () => {
  assert.equal(commandBrief('for f in *.ts; do wc -l $f; done'), 'wc');
  assert.equal(commandBrief('if [ -f x ]; then rm x; else touch x; fi'), 'rm, touch');
  assert.equal(commandBrief('while true; do sleep 1; done'), 'sleep');
});
