import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { chatAreas, type PromptContext } from '../src/app/agent-turn-runner.js';
import { deferred, failedRun, makeKit, okRun, processResult, tick, turn } from './helpers/runner-kit.js';

test('first turn stores session id and agent', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid-1', 'hi there') });
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual([out.ok, out.text, out.agentId, out.newSession, out.contextReset], [true, 'hi there', 'a', true, false]);
  assert.deepEqual(out.usage, { inputTokens: 10, cachedTokens: 2, outputTokens: 3, contextTokens: 13 });
  const rec = await kit.sessions.get('chat:oc_1');
  assert.deepEqual([rec?.sessionId, rec?.sessionAgent, rec?.cwd], ['sid-1', 'a', path.join(kit.config.agentCwd, 'oc_1')]);
  assert.equal(kit.adapters.a.requests[0].resumeSessionId, null);
});

test('second turn resumes with stored id', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid-1', 'ok') });
  await kit.runner.runChatTurn(turn());
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(kit.adapters.a.requests[1].resumeSessionId, 'sid-1');
  assert.equal(out.newSession, false);
});

test('threads keep separate sessions', async () => {
  let n = 0;
  const kit = await makeKit({ spawn: async () => okRun(`sid-${++n}`, 'ok') });
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 't1' }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 't2' }));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 't1' }));
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, null, 'sid-1']);
});

test('session id of agent A is never passed to agent B', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid-a', 'ok') });
  await kit.runner.runChatTurn(turn());
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, agent: 'b' }));
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(out.agentId, 'b');
  assert.equal(kit.adapters.b.requests[0].resumeSessionId, null);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionAgent, 'b');
});

test('resume-invalid retries once fresh and flags contextReset', async () => {
  let n = 0;
  const kit = await makeKit({
    agents: { a: { classify: (exit) => (/gone/.test(exit.stderrTail) ? 'resume-invalid' : 'unknown') } },
    spawn: async () => (++n === 2 ? failedRun('session gone') : okRun(`sid-${n}`, 'ok')),
  });
  await kit.runner.runChatTurn(turn());
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(kit.calls.length, 3);
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-1', null]);
  assert.deepEqual([out.ok, out.contextReset, out.newSession], [true, true, true]);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionId, 'sid-3');
});

test('resume-invalid on a fresh session is not retried', async () => {
  const kit = await makeKit({ agents: { a: { classify: () => 'resume-invalid' } }, spawn: async () => failedRun('gone') });
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(kit.calls.length, 1);
  assert.deepEqual([out.ok, out.failure], [false, 'resume-invalid']);
});

test('auth failure is not retried and keeps the stored session', async () => {
  let n = 0;
  const kit = await makeKit({
    agents: { a: { classify: () => 'auth' } },
    spawn: async () => (++n === 1 ? okRun('sid-1', 'ok') : failedRun('please login', 'not logged in')),
  });
  await kit.runner.runChatTurn(turn());
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(kit.calls.length, 2);
  assert.deepEqual([out.ok, out.failure, out.errorSummary], [false, 'auth', 'not logged in']);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.sessionId, 'sid-1');
});

test('exit 0 with blank text → empty-output', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid-1', '  \n ') });
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual([out.ok, out.failure, out.text], [false, 'empty-output', '']);
});

test('unavailable agent fails without spawning and gives the reason', async () => {
  const kit = await makeKit({ agents: { a: { probe: { available: false, detail: 'command not found: fake-a' } } }, spawn: async () => okRun('s', 'x') });
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(kit.calls.length, 0);
  assert.deepEqual([out.ok, out.failure], [false, 'agent-unavailable']);
  assert.match(out.errorSummary ?? '', /command not found/);
});

test('an agent id nobody registered fails as unavailable', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'x') });
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, agent: 'ghost' }));
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual([out.failure, kit.calls.length], ['agent-unavailable', 0]);
});

test('global cap: 5 turns with cap 4 → max 4 concurrent', async () => {
  const gate = deferred();
  let running = 0, peak = 0;
  const kit = await makeKit({
    env: { LARK_MAX_CONCURRENT_TURNS: '4', LARK_AGENT_MAX_CONCURRENT: '10' },
    spawn: async () => { running++; peak = Math.max(peak, running); await gate.promise; running--; return okRun('s', 'ok'); },
  });
  const all = Promise.all([1, 2, 3, 4, 5].map((i) => kit.runner.runChatTurn(turn(`oc_${i}`))));
  await tick(30);
  assert.equal(running, 4);
  gate.resolve();
  assert.equal((await all).filter((o) => o.ok).length, 5);
  assert.equal(peak, 4);
});

test('per-agent cap: 3 turns on one agent with cap 2 → max 2 concurrent', async () => {
  const gate = deferred();
  let running = 0, peak = 0;
  const kit = await makeKit({
    env: { LARK_AGENT_MAX_CONCURRENT: '2' },
    spawn: async () => { running++; peak = Math.max(peak, running); await gate.promise; running--; return okRun('s', 'ok'); },
  });
  const all = Promise.all([1, 2, 3].map((i) => kit.runner.runChatTurn(turn(`oc_${i}`))));
  await tick(30);
  assert.equal(running, 2);
  gate.resolve();
  await all;
  assert.equal(peak, 2);
});

test('abort(sessionKey) aborts the running turn only', async () => {
  const kit = await makeKit({
    spawn: (opts) => new Promise((resolve) => {
      const timer = setTimeout(() => resolve(okRun('s', 'finished')), 80);
      opts.signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(processResult({ aborted: true, exitCode: null })); });
    }),
  });
  const first = kit.runner.runChatTurn(turn('oc_1'));
  const second = kit.runner.runChatTurn(turn('oc_2'));
  await tick(15);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.equal(kit.runner.abort('chat:oc_1'), true);
  assert.equal(kit.runner.abort('chat:nobody'), false);
  assert.deepEqual([(await first).failure, (await second).ok], ['aborted', true]);
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('abort while waiting for a concurrency slot never spawns', async () => {
  const gate = deferred();
  const kit = await makeKit({ env: { LARK_MAX_CONCURRENT_TURNS: '1' }, spawn: async () => { await gate.promise; return okRun('s', 'ok'); } });
  const first = kit.runner.runChatTurn(turn('oc_1'));
  await tick(15); // let the first turn take the only slot
  const second = kit.runner.runChatTurn(turn('oc_2'));
  await tick(15);
  assert.equal(kit.calls.length, 1);
  assert.equal(kit.runner.abort('chat:oc_2'), true);
  assert.equal((await second).failure, 'aborted');
  gate.resolve();
  assert.equal((await first).ok, true);
  assert.equal(kit.calls.length, 1);
});

test('pendingHandoff is passed to buildPrompt once then cleared', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid', 'ok') });
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, pendingHandoff: { from: 'b', summary: 'we talked', createdAt: 1 } }));
  const seen: PromptContext[] = [];
  const input = turn('oc_1', { buildPrompt: (ctx) => { seen.push(ctx); return 'p'; } });
  await kit.runner.runChatTurn(input);
  await kit.runner.runChatTurn(input);
  assert.deepEqual(seen[0].handoff, { from: 'b', summary: 'we talked' });
  assert.equal(seen[1].handoff, undefined);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.pendingHandoff, undefined);
});

test('a failed turn keeps the pending handoff for the next attempt', async () => {
  let n = 0;
  const kit = await makeKit({ spawn: async () => (++n === 1 ? failedRun('boom') : okRun('sid', 'ok')) });
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, pendingHandoff: { from: 'b', summary: 's', createdAt: 1 } }));
  await kit.runner.runChatTurn(turn());
  assert.equal((await kit.sessions.get('chat:oc_1'))?.pendingHandoff?.from, 'b');
});

test('injectRules is true only on a new session; context carries display name, tier and image mode', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid', 'ok') });
  const seen: PromptContext[] = [];
  const input = turn('oc_1', { buildPrompt: (ctx) => { seen.push(ctx); return 'p'; } });
  await kit.runner.runChatTurn(input);
  await kit.runner.runChatTurn(input);
  assert.deepEqual(seen.map((c) => [c.newSession, c.injectRules]), [[true, true], [false, false]]);
  assert.deepEqual([seen[0].agentDisplayName, seen[0].sandbox, seen[0].imageInput], ['Fake a', 'workspace-write', 'path-in-prompt']);
});

test('model precedence: /model choice > chat default for that agent > configured default; aliases resolved', async () => {
  const kit = await makeKit({
    agents: { a: { defaultModelAliases: { neon: 'neon-high' } }, b: {} },
    env: { LARK_AGENT_A_MODEL: 'cfg-default' },
    chatDefaults: { oc_2: { agent: 'a', model: 'chat-model' }, oc_3: { agent: 'b', model: 'for-b-only' } },
    spawn: async () => okRun('sid', 'ok'),
  });
  await kit.runner.runChatTurn(turn('oc_1'));
  await kit.runner.runChatTurn(turn('oc_2'));
  await kit.sessions.update('chat:oc_2', 'oc_2', undefined, (r) => ({ ...r, models: { a: 'neon' } }));
  await kit.runner.runChatTurn(turn('oc_2'));
  await kit.sessions.update('chat:oc_3', 'oc_3', undefined, (r) => ({ ...r, agent: 'a' }));
  await kit.runner.runChatTurn(turn('oc_3'));
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.model), ['cfg-default', 'chat-model', 'neon-high', 'cfg-default']);
});

test('request: images only for flag-style agents, env without channel secrets, per-agent tier and command', async () => {
  const kit = await makeKit({
    agents: { a: { capabilities: { imageInput: 'flag' } }, b: {} },
    env: { LARK_AGENT_B_SANDBOX: 'read-only', LARK_AGENT_B_COMMAND: '/opt/b', LARK_AGENT_B_INHERIT_USER_CONFIG: 'true' },
    spawn: async () => okRun('sid', 'ok'),
  });
  const input = { imagePaths: ['/i.png'], extraWritableDirs: ['/w'], extraReadableDirs: ['/r'], env: { LARK_ACTIONS_TOKEN: 'tok' } };
  await kit.runner.runChatTurn(turn('oc_1', input));
  await kit.sessions.update('chat:oc_2', 'oc_2', undefined, (r) => ({ ...r, agent: 'b' }));
  await kit.runner.runChatTurn(turn('oc_2', input));
  const [ra] = kit.adapters.a.requests;
  const [rb] = kit.adapters.b.requests;
  assert.deepEqual([ra.imagePaths, rb.imagePaths], [['/i.png'], []]);
  assert.deepEqual(ra.env, { PATH: '/bin', LARK_ACTIONS_TOKEN: 'tok', NO_COLOR: '1' });
  assert.deepEqual([ra.extraWritableDirs, ra.extraReadableDirs], [['/w'], ['/r']]);
  assert.deepEqual([rb.sandbox, rb.command, rb.inheritUserConfig], ['read-only', '/opt/b', true]);
  assert.deepEqual([ra.sandbox, ra.command, ra.inheritUserConfig], ['workspace-write', null, false]);
});

test('a chat-default cwd that does not exist fails without spawning', async () => {
  const kit = await makeKit({ chatDefaults: { oc_1: { cwd: '/nonexistent/project/dir' } }, spawn: async () => okRun('s', 'x') });
  const out = await kit.runner.runChatTurn(turn('oc_1'));
  assert.deepEqual([out.failure, kit.calls.length], ['spawn', 0]);
  assert.match(out.errorSummary ?? '', /nonexistent/);
});

test('buildInvocation throwing is reported, not thrown', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'x') });
  kit.adapters.a.buildInvocation = () => { throw new Error('prompt too large'); };
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual([out.ok, out.failure, out.errorSummary], [false, 'unknown', 'prompt too large']);
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('timeout and spawn errors map to their failure kinds', async () => {
  let n = 0;
  const kit = await makeKit({
    spawn: async () => (++n === 1
      ? processResult({ timedOut: true, exitCode: null })
      : processResult({ exitCode: null, spawnError: Object.assign(new Error('spawn fake-a ENOENT'), { code: 'ENOENT' }) })),
  });
  assert.equal((await kit.runner.runChatTurn(turn())).failure, 'timeout');
  const out = await kit.runner.runChatTurn(turn());
  assert.equal(out.failure, 'spawn');
  assert.match(out.errorSummary ?? '', /ENOENT/);
});

test('runOnce leaves session files untouched and honours its own tier, cwd, resume id and timeout', async () => {
  const kit = await makeKit({ spawn: async () => okRun('once-sid', 'summary') });
  await kit.runner.runChatTurn(turn());
  const before = JSON.stringify(await kit.sessions.get('chat:oc_1'));
  const out = await kit.runner.runOnce({ agentId: 'b', prompt: 'summarise', sandbox: 'read-only', cwd: kit.home, resumeSessionId: 'old', timeoutMs: 1234 });
  assert.deepEqual([out.ok, out.text, out.agentId, out.newSession], [true, 'summary', 'b', false]);
  const [request] = kit.adapters.b.requests;
  assert.deepEqual([request.sandbox, request.cwd, request.resumeSessionId, request.prompt], ['read-only', kit.home, 'old', 'summarise']);
  assert.equal(kit.calls[1].timeoutMs, 1234);
  const after = await kit.sessions.get('chat:oc_1');
  assert.equal(JSON.stringify({ ...after, updatedAt: 0 }), JSON.stringify({ ...JSON.parse(before), updatedAt: 0 }));
});

test('events are forwarded to onEvent', async () => {
  const kit = await makeKit({
    spawn: async (opts) => { opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell' }); return okRun('s', 'ok'); },
  });
  const seen: string[] = [];
  await kit.runner.runChatTurn(turn('oc_1', { onEvent: (e) => seen.push(e.kind) }));
  assert.deepEqual(seen, ['tool']);
});

test('two turns for the same session never overlap, whatever lane they arrive on', async () => {
  const gate = deferred();
  let running = 0, peak = 0, n = 0;
  const kit = await makeKit({
    spawn: async () => { running++; peak = Math.max(peak, running); if (++n === 1) await gate.promise; running--; return okRun(`sid-${n}`, 'ok'); },
  });
  const first = kit.runner.runChatTurn(turn('oc_1'));
  const second = kit.runner.runChatTurn(turn('oc_1'));
  await tick(30);
  assert.equal(kit.calls.length, 1, 'the second turn waits for the first');
  gate.resolve();
  assert.deepEqual([(await first).ok, (await second).ok], [true, true]);
  assert.equal(peak, 1);
  assert.equal(kit.adapters.a.requests[1].resumeSessionId, 'sid-1', 'the second turn resumes what the first one created');
});

test('the outcome reports the working directory the turn ran in', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  assert.equal((await kit.runner.runChatTurn(turn())).cwd, path.join(kit.config.agentCwd, 'oc_1'));
});

test('each chat gets its own default work directory; threads of a chat share it; a configured cwd still wins', async () => {
  const project = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? '/tmp'), 'proj-'));
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok'), chatDefaults: { oc_3: { cwd: project } } });
  await kit.runner.runChatTurn(turn('oc_1'));
  await kit.runner.runChatTurn(turn('oc_2'));
  await kit.runner.runChatTurn(turn('oc_1', { threadId: 'omt_t' }));
  await kit.runner.runChatTurn(turn('oc_3'));
  const cwds = kit.adapters.a.requests.map((r) => r.cwd);
  assert.deepEqual(cwds, [path.join(kit.config.agentCwd, 'oc_1'), path.join(kit.config.agentCwd, 'oc_2'), path.join(kit.config.agentCwd, 'oc_1'), project]);
  assert.equal(fs.statSync(cwds[0]).mode & 0o777, 0o700);
});

test('a chat id cannot escape the work directory root', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  await kit.runner.runChatTurn(turn('../../etc'));
  const cwd = kit.adapters.a.requests[0].cwd;
  assert.equal(path.dirname(cwd), kit.config.agentCwd);
  assert.doesNotMatch(path.basename(cwd), /[./]/);
});

test('a busy agent does not hold up another agent (per-agent slot is taken before the global one)', async () => {
  const gate = deferred();
  const kit = await makeKit({ spawn: async () => { await gate.promise; return okRun('s', 'ok'); } });   // defaults: global 4, per agent 2
  const onA = [1, 2, 3, 4].map((i) => kit.runner.runChatTurn(turn(`oc_a${i}`)));
  // Wait for the state itself rather than a fixed delay: a loaded machine takes longer to get here.
  for (let i = 0; i < 1000 && kit.adapters.a.requests.length < 2; i++) await tick(5);
  await kit.sessions.update('chat:oc_b', 'oc_b', undefined, (r) => ({ ...r, agent: 'b' }));
  const onB = kit.runner.runChatTurn(turn('oc_b'));
  for (let i = 0; i < 1000 && kit.adapters.b.requests.length < 1; i++) await tick(5);
  await tick(30);
  assert.equal(kit.adapters.a.requests.length, 2, 'two turns on agent a run, two wait');
  assert.equal(kit.adapters.b.requests.length, 1, 'agent b starts although agent a has a backlog');
  gate.resolve();
  await Promise.all([...onA, onB]);
});

test('read-only tier: the action channel is withheld from the agent and the outcome says so', async () => {
  const kit = await makeKit({ env: { LARK_AGENT_SANDBOX: 'read-only' }, spawn: async () => okRun('s', 'ok') });
  const out = await kit.runner.runChatTurn(turn('oc_1', { extraWritableDirs: ['/turn'], extraReadableDirs: ['/inbox'], env: { LARK_ACTIONS_FILE: '/turn/a', LARK_ACTIONS_TOKEN: 't' } }));
  const [request] = kit.adapters.a.requests;
  assert.deepEqual(request.extraWritableDirs, []);
  assert.deepEqual(request.extraReadableDirs, ['/inbox']);
  assert.deepEqual(request.env, { PATH: '/bin', NO_COLOR: '1' });
  assert.equal(out.sandbox, 'read-only');
});

test('a first turn that times out still keeps its session, so the next message can continue it', async () => {
  let n = 0;
  const kit = await makeKit({
    spawn: async () => (++n === 1
      ? processResult({ timedOut: true, exitCode: null, events: [{ kind: 'session', sessionId: 'sid-interrupted' }] })
      : okRun('sid-interrupted', 'continued')),
  });
  assert.equal((await kit.runner.runChatTurn(turn())).failure, 'timeout');
  await kit.runner.runChatTurn(turn());
  assert.equal(kit.adapters.a.requests[1].resumeSessionId, 'sid-interrupted');
});

test('failure classification sees stderr and the parser\'s own error, never the model\'s output', async () => {
  const seen: unknown[] = [];
  const kit = await makeKit({
    agents: { a: { classify: (exit) => { seen.push(exit); return 'unknown'; } } },
    spawn: async () => processResult({ exitCode: 1, stderrTail: 'stderr text', stdoutTail: 'model said: 401 login rate limit', events: [{ kind: 'result', ok: false, error: 'parser error' }] }),
  });
  await kit.runner.runChatTurn(turn());
  assert.deepEqual(seen, [{ code: 1, stderrTail: 'stderr text', stdoutTail: '', resultError: 'parser error' }]);
});

test('runOnce under a session key is visible to isRunning, stoppable, and counted by abortAll; waitIdle waits for it', async () => {
  const kit = await makeKit({
    spawn: (opts) => new Promise((resolve) => { opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null }))); }),
  });
  const first = kit.runner.runOnce({ agentId: 'a', prompt: 'p', sandbox: 'read-only', cwd: kit.home, sessionKey: 'chat:oc_1' });
  await tick(15);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.equal(kit.runner.abort('chat:oc_1'), true);
  assert.equal((await first).failure, 'aborted');
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);

  const second = kit.runner.runOnce({ agentId: 'a', prompt: 'p', sandbox: 'read-only', cwd: kit.home });
  await tick(15);
  let idle = false;
  const waiting = kit.runner.waitIdle(2000).then((v) => { idle = v; });
  await tick(15);
  assert.equal(idle, false);
  assert.equal(kit.runner.abortAll(), 1);
  await second;
  await waiting;
  assert.equal(idle, true);
  assert.equal(await kit.runner.waitIdle(50), true);
});

test('a queued turn already makes the session busy', async () => {
  const gate = deferred();
  const kit = await makeKit({ spawn: async () => { await gate.promise; return okRun('s', 'ok'); } });
  const pending = kit.runner.runChatTurn(turn('oc_1'));
  assert.equal(kit.runner.isRunning('chat:oc_1'), true, 'busy from the moment the turn is accepted');
  gate.resolve();
  await pending;
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('a turn bound to one member never resumes a session bound to another, and the session it uses is bound to it', async () => {
  let n = 0;
  const kit = await makeKit({ spawn: async () => okRun(`sid-${++n}`, 'ok') });
  const alice = { policy: 'group-sender-private-v2', senderId: 'ou_alice' };
  const bob = { policy: 'group-sender-private-v2', senderId: 'ou_bob' };
  await kit.runner.runChatTurn(turn('oc_g', { visibility: alice }));
  await kit.runner.runChatTurn(turn('oc_g', { visibility: alice }));
  await kit.runner.runChatTurn(turn('oc_g', { visibility: bob }));
  await kit.runner.runChatTurn(turn('oc_g', { visibility: { policy: 'group-public-v2', senderId: 'ou_bob' } }));
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-1', null, null]);
  assert.deepEqual((await kit.sessions.get('chat:oc_g'))?.memoryVisibility, { policy: 'group-public-v2', senderId: 'ou_bob' });
});

test('the binding is checked in the session queue: a turn queued behind another member\'s running turn still starts fresh', async () => {
  const gate = deferred();
  let n = 0;
  const kit = await makeKit({ spawn: async () => { const id = ++n; if (id === 1) await gate.promise; return okRun(`sid-${id}`, 'ok'); } });
  const first = kit.runner.runChatTurn(turn('oc_g', { visibility: { policy: 'p', senderId: 'ou_alice' } }));
  const second = kit.runner.runChatTurn(turn('oc_g', { visibility: { policy: 'p', senderId: 'ou_bob' } }));
  await tick(20);
  gate.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, null]);
  assert.equal((await kit.sessions.get('chat:oc_g'))?.memoryVisibility?.senderId, 'ou_bob');
});

test('a turn without a binding (direct chat) resumes as before and leaves any stored binding alone', async () => {
  const kit = await makeKit({ spawn: async () => okRun('sid-1', 'ok') });
  await kit.runner.runChatTurn(turn());
  await kit.runner.runChatTurn(turn());
  assert.deepEqual(kit.adapters.a.requests.map((r) => r.resumeSessionId), [null, 'sid-1']);
  assert.equal((await kit.sessions.get('chat:oc_1'))?.memoryVisibility, undefined);
});

test('withSessionLock: waits for the running turn, holds later turns, and counts as busy', async () => {
  const gate = deferred();
  const order: string[] = [];
  const kit = await makeKit({ spawn: async () => { order.push('turn'); return okRun('s', 'ok'); } });
  const locked = kit.runner.withSessionLock('chat:oc_1', async () => { order.push('lock-start'); await gate.promise; order.push('lock-end'); return 42; });
  const queued = kit.runner.runChatTurn(turn());
  await tick(20);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.deepEqual(order, ['lock-start']);
  gate.resolve();
  assert.equal(await locked, 42);
  await queued;
  assert.deepEqual(order, ['lock-start', 'lock-end', 'turn']);
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
  await assert.rejects(kit.runner.withSessionLock('chat:oc_1', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(kit.runner.isRunning('chat:oc_1'), false);
});

test('every run — chat turn and one-off — carries the connector\'s protected paths as denied reads', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  await kit.runner.runChatTurn(turn());
  await kit.runner.runOnce({ agentId: 'a', prompt: 'p', sandbox: 'read-only', cwd: kit.home });
  for (const request of kit.adapters.a.requests) {
    assert.ok(request.deniedReadPaths.includes(kit.config.envPath));
    assert.ok(request.deniedReadPaths.includes(kit.config.sessionsDir));
    assert.ok(request.deniedReadPaths.includes(kit.config.memoriesDir));
    assert.ok(!request.deniedReadPaths.includes(kit.config.home), 'never the whole data directory: the work directories live in it');
  }
});

test('at the full-access tier no agent is reported as kept from reading connector files', async () => {
  const guarded = await makeKit({ spawn: async () => okRun('s', 'ok') });
  assert.equal(guarded.registry.status('a')?.readDeny, 'enforced');
  const open = await makeKit({ env: { LARK_AGENT_SANDBOX: 'full-access' }, spawn: async () => okRun('s', 'ok') });
  assert.equal(open.registry.status('a')?.readDeny, 'none');
});

test('a chat turn may read its own work directory, turn directory and attachments, and no other chat\'s', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  const turnDir = path.join(kit.config.turnsDir, 'turn-1');
  const inbox = path.join(kit.config.inboxDir, 'oc_1');
  await kit.runner.runChatTurn(turn('oc_1', { extraWritableDirs: [turnDir], scratchDir: turnDir, extraReadableDirs: [inbox] }));
  const request = kit.adapters.a.requests[0];
  for (const area of [kit.config.inboxDir, kit.config.turnsDir, kit.config.agentCwd]) assert.ok(request.deniedReadPaths.includes(area), area);
  assert.deepEqual([...(request.allowedReadPaths ?? [])].sort(), [path.join(kit.config.agentCwd, 'oc_1'), turnDir, inbox].sort());
});

test('a one-off run may read its own work directory only', async () => {
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok') });
  const cwd = path.join(kit.config.agentCwd, '_jobs', 'daily');
  await kit.runner.runOnce({ agentId: 'a', prompt: 'p', sandbox: 'workspace-write', cwd });
  const request = kit.adapters.a.requests[0];
  for (const area of [kit.config.inboxDir, kit.config.turnsDir, kit.config.agentCwd]) assert.ok(request.deniedReadPaths.includes(area), area);
  assert.deepEqual(request.allowedReadPaths, [cwd]);
});

test('a chat the owner pointed at the whole work directory root keeps it readable; attachments and turn directories of others stay denied', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-root-'));
  const kit = await makeKit({ spawn: async () => okRun('s', 'ok'), env: { LARK_AGENT_CWD: root }, chatDefaults: { oc_1: { cwd: root } } });
  await kit.runner.runChatTurn(turn('oc_1'));
  const request = kit.adapters.a.requests[0];
  assert.equal(request.cwd, root);
  assert.ok(request.deniedReadPaths.includes(kit.config.inboxDir));
  assert.ok(request.deniedReadPaths.includes(kit.config.turnsDir));
  assert.ok(!request.deniedReadPaths.includes(root));
  assert.deepEqual(request.allowedReadPaths, []);
});

test('a work directory root that contains the home directory or the data directory is not treated as a chat area', () => {
  const base = { home: '/data/connector', inboxDir: '/data/connector/inbox', turnsDir: '/data/connector/turns' };
  assert.deepEqual(chatAreas({ ...base, agentCwd: '/data/connector/workdir' }, '/home/u'), ['/data/connector/inbox', '/data/connector/turns', '/data/connector/workdir']);
  assert.deepEqual(chatAreas({ ...base, agentCwd: '/srv/work' }, '/home/u'), ['/data/connector/inbox', '/data/connector/turns', '/srv/work']);
  for (const root of ['/home/u', '/home', '/', '/data', '/data/connector']) {
    assert.deepEqual(chatAreas({ ...base, agentCwd: root }, '/home/u'), ['/data/connector/inbox', '/data/connector/turns'], root);
  }
});

test('an agent that loads the user\'s own settings is not reported as kept from reading: those settings can widen what it reads', async () => {
  const inheriting = await makeKit({ env: { LARK_AGENT_A_INHERIT_USER_CONFIG: 'true' }, spawn: async () => okRun('s', 'ok') });
  assert.equal(inheriting.registry.status('a')?.readDeny, 'none');
  assert.equal(inheriting.registry.status('b')?.readDeny, 'enforced');
});

test('an agent whose output does not say what the conversation holds is asked for it after the turn', async () => {
  const asked: string[] = [];
  const bare = (): ReturnType<typeof okRun> => {
    const run = okRun('sid-ctx', 'done');
    return { ...run, events: run.events.map((e) => (e.kind === 'usage' ? { kind: 'usage' as const, inputTokens: 80_625, cachedTokens: 67_200, outputTokens: 80 } : e)) };
  };
  const kit = await makeKit({
    spawn: async () => bare(),
    agents: { a: { readContextUsage: async (sessionId) => { asked.push(sessionId); return { contextTokens: 26_973, contextWindow: 475_000 }; } }, b: { readContextUsage: async () => { throw new Error('unreadable'); } }, c: {} },
  });
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual(asked, ['sid-ctx']);
  assert.deepEqual(out.usage, { inputTokens: 80_625, cachedTokens: 67_200, outputTokens: 80, contextTokens: 26_973, contextWindow: 475_000 });

  const once = await kit.runner.runOnce({ agentId: 'b', model: null, prompt: 'p', sandbox: 'read-only', cwd: kit.config.agentCwd });
  assert.deepEqual([once.ok, once.usage], [true, { inputTokens: 80_625, cachedTokens: 67_200, outputTokens: 80 }], 'a size that cannot be read is left out; the turn is not failed for it');
  const plain = await kit.runner.runOnce({ agentId: 'c', model: null, prompt: 'p', sandbox: 'read-only', cwd: kit.config.agentCwd });
  assert.deepEqual(plain.usage, { inputTokens: 80_625, cachedTokens: 67_200, outputTokens: 80 });
});

test('a size the agent reported itself is not looked up again', async () => {
  let asked = 0;
  const kit = await makeKit({ spawn: async () => okRun('sid-1', 'hi'), agents: { a: { readContextUsage: async () => { asked++; return { contextTokens: 1 }; } } } });
  const out = await kit.runner.runChatTurn(turn());
  assert.deepEqual([asked, out.usage.contextTokens], [0, 13]);
});
