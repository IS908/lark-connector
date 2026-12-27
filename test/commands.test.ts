import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPACT_PROMPT, CommandHandler, HANDOFF_PROMPT, type AccessControl } from '../src/app/command-handler.js';
import { parseCommand } from '../src/domain/commands.js';
import { deferred, failedRun, makeKit, okRun, processResult, tick, turn, type Kit, type SpawnFn } from './helpers/runner-kit.js';

function fakeAccess(): AccessControl & { calls: unknown[] } {
  const lists = { allowed_user_ids: [] as string[], allowed_chat_ids: [] as string[], group_no_mention_chat_ids: [] as string[] };
  const calls: unknown[] = [];
  return {
    calls,
    snapshot: () => ({ ...lists }),
    async mutate(args) {
      calls.push(args);
      const list = lists[args.list];
      const has = list.includes(args.value);
      if (args.action === 'add' && !has) list.push(args.value);
      if (args.action === 'remove' && has) list.splice(list.indexOf(args.value), 1);
      return { changed: args.action === 'add' ? !has : has, snapshot: { ...lists } };
    },
  };
}

async function setup(spawn: SpawnFn, env: Record<string, string> = {}, agents?: Parameters<typeof makeKit>[0]['agents']) {
  const kit = await makeKit({ spawn, agents, env: { LARK_OWNER_OPEN_ID: 'ou_owner', ...env } });
  const access = fakeAccess();
  const handler = new CommandHandler({ runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, access, config: kit.config });
  const run = (text: string, senderId = 'ou_user', chatId = 'oc_1') => handler.handle(parseCommand(text)!, { chatId, senderId, chatType: 'p2p' });
  return { kit, access, handler, run };
}
const session = (kit: Kit, key = 'chat:oc_1') => kit.sessions.get(key);

test('parseCommand', () => {
  assert.equal(parseCommand('hello'), null);
  assert.equal(parseCommand('/unknown'), null);
  assert.equal(parseCommand('/newspaper'), null);
  assert.equal(parseCommand('/new thing'), null);
  assert.equal(parseCommand('not /agent'), null);
  assert.deepEqual(parseCommand('/agent'), { kind: 'agent-show' });
  assert.deepEqual(parseCommand('  /AGENT  '), { kind: 'agent-show' });
  assert.deepEqual(parseCommand('/handoff b'), { kind: 'agent-switch', agentId: 'b', fresh: false });
  assert.deepEqual(parseCommand('  /HANDOFF   b '), { kind: 'agent-switch', agentId: 'b', fresh: false });
  assert.deepEqual(parseCommand('/switch b'), { kind: 'agent-switch', agentId: 'b', fresh: true });
  assert.deepEqual(parseCommand('/model'), { kind: 'model-show' });
  assert.deepEqual(parseCommand('/model reset'), { kind: 'model-reset' });
  assert.deepEqual(parseCommand('/model my model "x"; $(id)'), { kind: 'model-set', name: 'my model "x"; $(id)' });
  assert.deepEqual(parseCommand('/new'), { kind: 'new' });
  assert.deepEqual(parseCommand('/compact'), { kind: 'compact' });
  assert.deepEqual(parseCommand('@_user_1 /Compact '), { kind: 'compact' });
  assert.equal(parseCommand('/compact the report'), null, 'with more behind it, it is a sentence for the agent');
  assert.deepEqual(parseCommand('/stop'), { kind: 'stop' });
  assert.deepEqual(parseCommand('/help'), { kind: 'help' });
  assert.deepEqual(parseCommand('/access add user ou_1'), { kind: 'access', args: ['add', 'user', 'ou_1'] });
  for (const text of ['/handoff', '/switch', '/switch --x', '/handoff -b do it']) {
    const parsed = parseCommand(text)!;
    assert.equal(parsed.kind, 'invalid', text);
    assert.match((parsed as { message: string }).message, /\/handoff <agent>.*\/switch <agent>/, 'the usage names both commands');
  }
  assert.equal(parseCommand('/stop please')!.kind, 'invalid', 'a stop request with extra words must not be queued behind the turn');
  assert.equal(parseCommand('/stop now!')!.kind, 'invalid');
  assert.deepEqual(parseCommand('/flush'), { kind: 'flush' });
  assert.deepEqual(parseCommand('/memory'), { kind: 'memory-show' });
  assert.deepEqual(parseCommand('/forget ab12cd34'), { kind: 'forget', hash: 'ab12cd34', tier: 'public', promoteToRule: false });
  assert.deepEqual(parseCommand('/forget AB12CD34 --private --rule'), { kind: 'forget', hash: 'ab12cd34', tier: 'private', promoteToRule: true });
  assert.equal(parseCommand('/forget')!.kind, 'invalid');
  assert.equal(parseCommand('/forget nothex!!')!.kind, 'invalid');
  assert.equal(parseCommand('/forget ab12cd34 extra')!.kind, 'invalid');
  assert.equal(parseCommand('/flush now'), null);
  assert.equal(parseCommand('/memory leak in my app'), null, 'ordinary text that starts with a command word');
});

test('a leading @mention placeholder does not hide the command', () => {
  assert.deepEqual(parseCommand('@_user_1 /handoff b'), { kind: 'agent-switch', agentId: 'b', fresh: false });
});

test('/agent shows the current agent and every agent with its status', async () => {
  const { run } = await setup(async () => okRun('s', 'x'), {}, { a: {}, b: { probe: { available: false, detail: 'command not found: fake-b' } } });
  const { reply } = await run('/agent');
  assert.match(reply, /Fake a/);
  assert.match(reply, /command not found: fake-b/);
  assert.match(reply, /workspace-write/);
});

test('switch to unknown or disabled agent is rejected with the available list', async () => {
  const { kit, run } = await setup(async () => okRun('s', 'x'), {}, { a: {}, b: { probe: { available: false, detail: 'gone' } }, c: {} });
  for (const target of ['ghost', 'b']) {
    const { reply } = await run(`/handoff ${target}`);
    assert.match(reply, /a/);
    assert.match(reply, /\bc\b/);
    assert.equal((await session(kit))?.agent ?? null, null);
  }
  assert.equal(kit.calls.length, 0);
});

test('switching to the agent already in use changes nothing', async () => {
  const { kit, run } = await setup(async () => okRun('sid-a', 'x'));
  await kit.runner.runChatTurn(turn());
  await run('/handoff a');
  assert.equal((await session(kit))?.sessionId, 'sid-a');
  assert.equal(kit.calls.length, 1);
});

test('handoff: old agent summarises, new agent starts fresh with pendingHandoff', async () => {
  let n = 0;
  const { kit, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'chat reply') : okRun('sid-a', 'we discussed X and decided Y')));
  await kit.runner.runChatTurn(turn());
  const { reply } = await run('/handoff b');
  const summaryRequest = kit.adapters.a.requests[1];
  assert.deepEqual([summaryRequest.resumeSessionId, summaryRequest.sandbox, summaryRequest.prompt], ['sid-a', 'read-only', HANDOFF_PROMPT]);
  assert.equal(kit.calls[1].timeoutMs, 120000);
  const rec = await session(kit);
  assert.deepEqual([rec?.agent, rec?.sessionId, rec?.sessionAgent], ['b', null, null]);
  assert.deepEqual([rec?.pendingHandoff?.from, rec?.pendingHandoff?.summary], ['Fake a', 'we discussed X and decided Y']);
  assert.match(reply, /Fake b/);
  assert.match(reply, /交接/);
});

test('handoff failure falls back to fresh and says so', async () => {
  let n = 0;
  const { kit, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'x') : failedRun('boom')));
  await kit.runner.runChatTurn(turn());
  const { reply } = await run('/handoff b');
  const rec = await session(kit);
  assert.deepEqual([rec?.agent, rec?.sessionId, rec?.pendingHandoff], ['b', null, undefined]);
  assert.match(reply, /交接失败/);
  assert.match(reply, /不继承/);
});

test('handoff timeout falls back to fresh', async () => {
  let n = 0;
  const { kit, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'x') : processResult({ timedOut: true, exitCode: null })));
  await kit.runner.runChatTurn(turn());
  const { reply } = await run('/handoff b');
  assert.equal((await session(kit))?.pendingHandoff, undefined);
  assert.match(reply, /交接失败/);
});

test('/switch skips the summary run', async () => {
  const { kit, run } = await setup(async () => okRun('sid-a', 'x'));
  await kit.runner.runChatTurn(turn());
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, pendingHandoff: { from: 'old', summary: 'stale', createdAt: 1 } }));
  const { reply } = await run('/switch b');
  assert.equal(kit.calls.length, 1);
  const rec = await session(kit);
  assert.deepEqual([rec?.agent, rec?.sessionId, rec?.pendingHandoff], ['b', null, undefined]);
  assert.match(reply, /不继承/);
});

test('/agent only shows: with an agent after it, it switches nothing and points at the two commands', async () => {
  const { kit, run } = await setup(async () => okRun('sid-a', 'x'));
  await kit.runner.runChatTurn(turn());
  for (const text of ['/agent b', '/agent b --fresh', '/agent a b c']) {
    const { reply } = await run(text);
    assert.match(reply, /\/handoff/, text);
    assert.match(reply, /\/switch/, text);
  }
  assert.match((await run('/agent b')).reply, /\/handoff b.*\/switch b/s, 'with the agent already filled in');
  assert.equal(kit.calls.length, 1, 'no summary run');
  assert.equal((await session(kit))?.agent ?? null, null, 'the chat still uses its own agent');
});

test('no previous session → no summary run even in handoff mode', async () => {
  const { kit, run } = await setup(async () => okRun('s', 'x'));
  await run('/handoff b');
  assert.equal(kit.calls.length, 0);
  assert.equal((await session(kit))?.agent, 'b');
});

test('commands are refused while a turn is running, except /stop', async () => {
  const gate = deferred();
  const { kit, run } = await setup((opts) => new Promise((resolve) => {
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
    void gate.promise.then(() => resolve(okRun('s', 'done')));
  }));
  const running = kit.runner.runChatTurn(turn());
  await tick(15);
  for (const text of ['/handoff b', '/switch b', '/model x', '/model reset', '/new', '/compact']) {
    assert.match((await run(text)).reply, /\/stop/, text);
  }
  assert.equal((await session(kit))?.agent ?? null, null);
  assert.doesNotMatch((await run('/agent')).reply, /请先/);
  const { reply } = await run('/stop');
  assert.match(reply, /已终止/);
  assert.equal((await running).failure, 'aborted');
  gate.resolve();
});

test('/stop with nothing running says so', async () => {
  const { run } = await setup(async () => okRun('s', 'x'));
  assert.match((await run('/stop')).reply, /没有在运行/);
});

test('/model stores raw name per agent; reset removes it; /model shows aliases', async () => {
  const { kit, run } = await setup(async () => okRun('s', 'x'), { LARK_AGENT_A_MODEL_ALIASES: '{"fast":"a-fast-1"}' }, { a: { defaultModelAliases: { neon: 'neon-high' } }, b: {} });
  await run('/model neon');
  assert.deepEqual((await session(kit))?.models, { a: 'neon' });
  const shown = (await run('/model')).reply;
  assert.match(shown, /neon-high/);
  assert.match(shown, /a-fast-1/);
  await run('/switch b');
  await run('/model weird name "q"');
  assert.deepEqual((await session(kit))?.models, { a: 'neon', b: 'weird name "q"' });
  await run('/model reset');
  assert.deepEqual((await session(kit))?.models, { a: 'neon' });
});

test('/new clears the session and any pending handoff but keeps agent and models', async () => {
  const { kit, run } = await setup(async () => okRun('sid-a', 'x'));
  await kit.runner.runChatTurn(turn());
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, agent: 'a', models: { a: 'm' }, pendingHandoff: { from: 'x', summary: 's', createdAt: 1 } }));
  await run('/new');
  const rec = await session(kit);
  assert.deepEqual([rec?.sessionId, rec?.pendingHandoff, rec?.agent, rec?.models], [null, undefined, 'a', { a: 'm' }]);
});

test('/access is owner-only', async () => {
  const { access, run } = await setup(async () => okRun('s', 'x'));
  assert.match((await run('/access add user ou_new', 'ou_user')).reply, /owner/);
  assert.equal(access.calls.length, 0);
  await run('/access add user ou_new', 'ou_owner');
  assert.deepEqual(access.calls, [{ action: 'add', list: 'allowed_user_ids', value: 'ou_new', updatedBy: 'ou_owner' }]);
  await run('/access add no-mention oc_grp', 'ou_owner');
  await run('/access remove chat oc_x', 'ou_owner');
  assert.deepEqual(access.calls.slice(1).map((c) => (c as { list: string }).list), ['group_no_mention_chat_ids', 'allowed_chat_ids']);
  assert.match((await run('/access', 'ou_owner')).reply, /ou_new/);
});

test('/access rejects malformed input and an unset owner', async () => {
  const { access, run } = await setup(async () => okRun('s', 'x'));
  for (const text of ['/access add user', '/access add user not-an-id', '/access frobnicate user ou_1', '/access add chat ou_wrong_kind']) {
    await run(text, 'ou_owner');
  }
  assert.equal(access.calls.length, 0);
  const noOwner = await setup(async () => okRun('s', 'x'), { LARK_OWNER_OPEN_ID: '' });
  const unconfigured = (await noOwner.run('/access', 'ou_anyone')).reply;
  assert.match(unconfigured, /LARK_OWNER_OPEN_ID/);
  assert.match(unconfigured, /你的 open_id 是 ou_anyone/, 'tells the sender their own open_id, which is what the setting needs');
  // An id of another kind is not an open_id and would not work as the setting: it is not offered as one.
  assert.doesNotMatch((await noOwner.run('/access', 'on_union_id_1')).reply, /open_id 是/);
});

test('/access … current stands for the group the command is sent in', async () => {
  const { access, handler } = await setup(async () => okRun('s', 'x'));
  const inGroup = (text: string, chatId = 'oc_this_group') => handler.handle(parseCommand(text)!, { chatId, senderId: 'ou_owner', chatType: 'group', threadId: 'omt_topic' });
  const added = (await inGroup('/access add chat current')).reply;
  assert.match(added, /oc_this_group/, 'the reply names the id that was used');
  await inGroup('/access add no-mention current');
  await inGroup('/access remove chat CURRENT');
  assert.deepEqual(access.calls.map((c) => [(c as { action: string }).action, (c as { list: string }).list, (c as { value: string }).value]), [
    ['add', 'allowed_chat_ids', 'oc_this_group'],
    ['add', 'group_no_mention_chat_ids', 'oc_this_group'],
    ['remove', 'allowed_chat_ids', 'oc_this_group'],
  ]);
});

test('/access … current is refused where there is no group to name, and for the user list', async () => {
  const { access, handler, run } = await setup(async () => okRun('s', 'x'));
  // A private chat is let in through the user list; listing its id as a group would let in nobody.
  const inPrivate = (await run('/access add chat current', 'ou_owner')).reply;
  assert.match(inPrivate, /群里/);
  const inComment = (await handler.handle(parseCommand('/access add chat current')!, { chatId: 'doc:abc', senderId: 'ou_owner', chatType: 'doc_comment' })).reply;
  assert.match(inComment, /群里/);
  const forUser = (await handler.handle(parseCommand('/access add user current')!, { chatId: 'oc_g', senderId: 'ou_owner', chatType: 'group' })).reply;
  assert.match(forUser, /ou_/);
  assert.equal(access.calls.length, 0);
  // Somebody else's `current` changes nothing either.
  await handler.handle(parseCommand('/access add chat current')!, { chatId: 'oc_g', senderId: 'ou_user', chatType: 'group' });
  assert.equal(access.calls.length, 0);
});

test('/help lists every command; invalid input explains itself', async () => {
  const { run } = await setup(async () => okRun('s', 'x'));
  const help = (await run('/help')).reply;
  for (const c of ['/agent', '/model', '/new', '/stop', '/access', '/help']) assert.ok(help.includes(c), c);
  assert.match((await run('/handoff')).reply, /\/handoff/);
});

test('/model refuses names that could be read as an option, carry control characters, or are too long', async () => {
  const { kit, run } = await setup(async () => okRun('s', 'x'));
  for (const bad of ['--dangerously-skip-permissions', '-m other', 'a\tb', 'x'.repeat(129)]) {
    const { reply } = await run(`/model ${bad}`);
    assert.match(reply, /模型名/, bad);
  }
  assert.deepEqual((await session(kit))?.models ?? {}, {});
  await run('/model constructor');
  assert.deepEqual((await session(kit))?.models, { a: 'constructor' });
});

test('handoff: the user is told at once, the session is busy meanwhile, and /stop cancels the switch', async () => {
  let n = 0;
  const { kit, handler } = await setup((opts) => new Promise((resolve) => {
    if (++n === 1) { resolve(okRun('sid-a', 'x')); return; }
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
  }));
  await kit.runner.runChatTurn(turn());
  const notes: string[] = [];
  const ctx = { chatId: 'oc_1', senderId: 'ou_user', chatType: 'p2p', notify: async (text: string) => { notes.push(text); } };
  const switching = handler.handle(parseCommand('/handoff b')!, ctx);
  await tick(20);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /总结/);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.match((await handler.handle(parseCommand('/switch b')!, ctx)).reply, /\/stop/, 'a second switch is refused while the first is summarising');
  assert.match((await handler.handle(parseCommand('/stop')!, ctx)).reply, /已终止/);
  assert.match((await switching).reply, /已取消/);
  const rec = await session(kit);
  assert.deepEqual([rec?.agent ?? null, rec?.sessionId, rec?.pendingHandoff], [null, 'sid-a', undefined]);
});

test('in a group, or without a known chat type, /agent never asks the old agent session for a summary', async () => {
  const { kit, handler } = await setup(async () => okRun('sid-a', 'x'));
  for (const [chatId, chatType] of [['oc_g1', 'group'], ['oc_g2', undefined]] as const) {
    await kit.runner.runChatTurn(turn(chatId));
    const calls = kit.calls.length;
    await handler.handle(parseCommand('/handoff b')!, { chatId, senderId: 'ou_user', ...(chatType ? { chatType } : {}) });
    assert.equal(kit.calls.length, calls, chatId);
    const rec = await kit.sessions.get(`chat:${chatId}`);
    assert.deepEqual([rec?.agent, rec?.sessionId, rec?.pendingHandoff], ['b', null, undefined]);
  }
});

test('/new holds the session: a message sent while the old conversation is being archived runs in the new one', async () => {
  const { kit, handler } = await setup(async () => okRun('sid-new', 'x'));
  const gate = deferred();
  const order: string[] = [];
  const memory = {
    hasBuffered: () => true,
    flush: async () => { order.push('archive-start'); await gate.promise; order.push('archive-end'); return { status: 'flushed' as const, summary: 'Earlier: plan B was chosen.', messageCount: 2 }; },
    resetInjection: () => {}, listOwnMemory: async () => [], forget: async () => ({ removed: false, ruleAdded: false }),
  };
  const withMemory = new CommandHandler({
    runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, config: kit.config, memory,
    access: { snapshot: () => ({ allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }), mutate: async () => ({ changed: false, snapshot: { allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] } }) },
  });
  void handler;
  await kit.sessions.update('chat:oc_1', 'oc_1', undefined, (r) => ({ ...r, sessionId: 'sid-old', sessionAgent: 'a', cwd: `${kit.config.agentCwd}/oc_1` }));
  const starting = withMemory.handle(parseCommand('/new')!, { chatId: 'oc_1', senderId: 'ou_user', chatType: 'p2p', messageId: 'om_new' });
  await tick(20);
  const seenHandoff: Array<string | undefined> = [];
  const during = kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { seenHandoff.push(ctx.handoff?.summary); return 'p'; } }));
  await tick(20);
  assert.equal(kit.calls.length, 0, 'the message waits for /new');
  gate.resolve();
  assert.match((await starting).reply, /摘要/);
  await during;
  assert.equal(kit.adapters.a.requests[0].resumeSessionId, null, 'it did not resume the old session');
  assert.deepEqual(seenHandoff, ['Earlier: plan B was chosen.']);
  const rec = await kit.sessions.get('chat:oc_1');
  assert.deepEqual([rec?.sessionId, rec?.pendingHandoff, rec?.boundary?.generation], ['sid-new', undefined, 1]);
});

test('a switch can carry the message for the new agent in the same line', () => {
  assert.deepEqual(parseCommand('/handoff b why is the build red?'), { kind: 'agent-switch', agentId: 'b', fresh: false, message: 'why is the build red?' });
  assert.deepEqual(parseCommand('/switch b  start over:\n  second line  '), { kind: 'agent-switch', agentId: 'b', fresh: true, message: 'start over:\n  second line' });
  assert.deepEqual(parseCommand('@_user_1 /handoff b look at this'), { kind: 'agent-switch', agentId: 'b', fresh: false, message: 'look at this' });
  assert.deepEqual(parseCommand('/handoff b'), { kind: 'agent-switch', agentId: 'b', fresh: false }, 'no message: only the switch');
  assert.deepEqual(parseCommand('/handoff b --fresh'), { kind: 'agent-switch', agentId: 'b', fresh: false, message: '--fresh' }, 'what follows the agent is the message, never an option');
});

test('an agent\'s own id is a command: switch to it with a handoff, and pass the rest on as the message', () => {
  const ids = ['a', 'b', 'new'];
  assert.deepEqual(parseCommand('/b why is the build red?', ids), { kind: 'agent-switch', agentId: 'b', fresh: false, message: 'why is the build red?' });
  assert.deepEqual(parseCommand('/B', ids), { kind: 'agent-switch', agentId: 'b', fresh: false });
  assert.deepEqual(parseCommand('@_user_1 /a hello', ids), { kind: 'agent-switch', agentId: 'a', fresh: false, message: 'hello' });
  assert.deepEqual(parseCommand('/new', ids), { kind: 'new' }, 'a built-in command is never taken for an agent');
  assert.equal(parseCommand('/zzz hello', ids), null, 'an unknown word is ordinary text');
  assert.equal(parseCommand('/b hello'), null, 'without the list of agents there is no such command');
  assert.equal(parseCommand('b hello', ids), null, 'only with the slash: sentences may begin with an agent\'s name');
  assert.equal(parseCommand('/bb hello', ids), null);
});

test('a model can be named with the agent, in every form of the switch', () => {
  const ids = ['a', 'b'];
  assert.deepEqual(parseCommand('/b:Model-X why?', ids), { kind: 'agent-switch', agentId: 'b', fresh: false, model: 'Model-X', message: 'why?' });
  assert.deepEqual(parseCommand('/B:Model-X', ids), { kind: 'agent-switch', agentId: 'b', fresh: false, model: 'Model-X' }, 'the model keeps its spelling');
  assert.deepEqual(parseCommand('/handoff b:m1 why?'), { kind: 'agent-switch', agentId: 'b', fresh: false, model: 'm1', message: 'why?' });
  assert.deepEqual(parseCommand('/switch b:vendor/m:2 hi'), { kind: 'agent-switch', agentId: 'b', fresh: true, model: 'vendor/m:2', message: 'hi' }, 'only the first colon separates');
  for (const text of ['/b: hi', '/handoff b: hi', '/handoff :m hi']) assert.equal(parseCommand(text, ids)!.kind, 'invalid', text);
  assert.equal(parseCommand('/zzz:m hi', ids), null);
});

test('details of naming the agent: either width of colon, any case, and never another command as the message', () => {
  const ids = ['alpha', 'b'];
  assert.deepEqual(parseCommand('/alpha：m1 hi', ids), { kind: 'agent-switch', agentId: 'alpha', fresh: false, model: 'm1', message: 'hi' });
  assert.deepEqual(parseCommand('/switch b：m1 hi', ids), { kind: 'agent-switch', agentId: 'b', fresh: true, model: 'm1', message: 'hi' });
  assert.deepEqual(parseCommand('/handoff Alpha hi', ids), { kind: 'agent-switch', agentId: 'alpha', fresh: false, message: 'hi' });
  assert.deepEqual(parseCommand('/HANDOFF ALPHA:M1', ids), { kind: 'agent-switch', agentId: 'alpha', fresh: false, model: 'M1' });
  for (const text of ['/switch b /stop', '/b /new', '/b /b hi', '/handoff alpha /model x']) {
    const parsed = parseCommand(text, ids)!;
    assert.equal(parsed.kind, 'invalid', text);
    assert.match((parsed as { message: string }).message, /另一条指令/);
  }
  // What merely looks like a command word is a question like any other.
  assert.deepEqual(parseCommand('/b /etc/hosts 里有什么', ids), { kind: 'agent-switch', agentId: 'b', fresh: false, message: '/etc/hosts 里有什么' });
  // Paths and file names that begin like an agent are ordinary text.
  for (const text of ['/alpha/src/x.ts', '/alpha.md', '/b帮我看']) assert.equal(parseCommand(text, ids), null, text);
});

test('/compact: the agent sums up its own session, which is then replaced by a new one of the same agent that starts from the summary', async () => {
  let n = 0;
  const { kit, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'chat reply') : okRun('sid-a', 'we discussed X and decided Y')), { LARK_AGENT_A_MODEL: 'model-x' });
  await kit.runner.runChatTurn(turn());
  const { reply } = await run('/compact');
  const summaryRequest = kit.adapters.a.requests[1];
  assert.deepEqual([summaryRequest.resumeSessionId, summaryRequest.sandbox, summaryRequest.prompt, summaryRequest.model], ['sid-a', 'read-only', COMPACT_PROMPT, 'model-x']);
  assert.equal(kit.calls[1].timeoutMs, 120000);
  const rec = await session(kit);
  assert.deepEqual([rec?.agent ?? null, rec?.sessionId, rec?.sessionAgent], [null, null, null], 'the same agent, no session yet');
  assert.deepEqual([rec?.pendingHandoff?.summary, rec?.pendingHandoff?.compacted], ['we discussed X and decided Y', true]);
  assert.match(reply, /已压缩/);
  assert.match(reply, /Fake a/);

  let handoff: unknown;
  const next = await kit.runner.runChatTurn(turn('oc_1', { buildPrompt: (ctx) => { handoff = ctx.handoff; return 'p'; } }));
  assert.deepEqual([next.agentId, next.newSession, kit.adapters.a.requests[2].resumeSessionId], ['a', true, null]);
  assert.deepEqual(handoff, { from: 'Fake a', summary: 'we discussed X and decided Y', compacted: true }, 'the next turn is told it continues a compacted conversation');
  assert.equal((await session(kit))?.pendingHandoff, undefined, 'used once');
});

test('/compact that gets no summary leaves the conversation exactly as it was', async () => {
  for (const second of [() => failedRun('boom'), () => processResult({ timedOut: true, exitCode: null }), () => okRun('sid-a', '   ')]) {
    let n = 0;
    const { kit, run } = await setup(async () => (++n === 1 ? okRun('sid-a', 'x') : second()));
    await kit.runner.runChatTurn(turn());
    const { reply } = await run('/compact');
    const rec = await session(kit);
    assert.deepEqual([rec?.sessionId, rec?.sessionAgent, rec?.pendingHandoff], ['sid-a', 'a', undefined]);
    assert.match(reply, /压缩失败/);
    assert.match(reply, /保持不变/);
  }
});

test('/compact with no session to sum up does nothing and says so', async () => {
  const { kit, run } = await setup(async () => okRun('sid-a', 'x'));
  assert.match((await run('/compact')).reply, /没有可以压缩的/);
  assert.equal(kit.calls.length, 0);
  assert.equal(await session(kit), null);
});

test('/compact: the user is told at once, the session is busy meanwhile, and /stop cancels it', async () => {
  let n = 0;
  const { kit, handler } = await setup((opts) => new Promise((resolve) => {
    if (++n === 1) { resolve(okRun('sid-a', 'x')); return; }
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
  }));
  await kit.runner.runChatTurn(turn());
  const notes: string[] = [];
  const ctx = { chatId: 'oc_1', senderId: 'ou_user', chatType: 'p2p', notify: async (text: string) => { notes.push(text); } };
  const compacting = handler.handle(parseCommand('/compact')!, ctx);
  for (let i = 0; i < 400 && notes.length === 0; i++) await tick(5);
  assert.match(notes[0], /总结/);
  assert.match(notes[0], /\/stop/);
  assert.equal(kit.runner.isRunning('chat:oc_1'), true);
  assert.match((await handler.handle(parseCommand('/compact')!, ctx)).reply, /\/stop/, 'a second one is refused while the first is summarising');
  assert.match((await handler.handle(parseCommand('/stop')!, ctx)).reply, /已终止/);
  assert.match((await compacting).reply, /已取消压缩/);
  const rec = await session(kit);
  assert.deepEqual([rec?.sessionId, rec?.pendingHandoff], ['sid-a', undefined]);
});

test('/compact in a group never asks the agent session, which may hold one member\'s private lines: the summary is written from what was said in the chat', async () => {
  const { kit } = await setup(async () => okRun('sid-a', 'x'));
  const flushes: unknown[] = [];
  const memory = (buffered: boolean, outcome: { status: 'flushed' | 'failed'; summary?: string }) => ({
    hasBuffered: () => buffered,
    flush: async (_chat: string, opts: unknown) => { flushes.push(opts); return outcome; },
    resetInjection: () => {}, listOwnMemory: async () => [], forget: async () => ({ removed: false, ruleAdded: false }),
  });
  const handlerWith = (m?: ReturnType<typeof memory>) => new CommandHandler({
    runner: kit.runner, registry: kit.registry, sessions: kit.sessions, chatDefaults: kit.chatDefaults, config: kit.config, access: fakeAccess(), ...(m ? { memory: m } : {}),
  });
  const compact = (h: CommandHandler, chatId: string) => h.handle(parseCommand('/compact')!, { chatId, senderId: 'ou_user', chatType: 'group' });

  await kit.runner.runChatTurn(turn('oc_g1'));
  const calls = kit.calls.length;
  assert.match((await compact(handlerWith(memory(true, { status: 'flushed', summary: 'The group agreed on plan B.' })), 'oc_g1')).reply, /已压缩/);
  assert.equal(kit.calls.length, calls, 'no run in the old session');
  assert.deepEqual(flushes, [{ threadId: undefined, reason: 'new_session', forHandoff: true, mainOnly: true, sessionKey: 'chat:oc_g1', timeoutMs: 120000 }],
    'this conversation only, as a turn of its session (so /stop reaches it), with the time limit of a handoff');
  const rec = await kit.sessions.get('chat:oc_g1');
  assert.deepEqual([rec?.sessionId, rec?.pendingHandoff?.summary, rec?.pendingHandoff?.compacted], [null, 'The group agreed on plan B.', true]);

  await kit.runner.runChatTurn(turn('oc_g2'));
  for (const h of [handlerWith(), handlerWith(memory(false, { status: 'flushed' })), handlerWith(memory(true, { status: 'failed' }))]) {
    const { reply } = await compact(h, 'oc_g2');
    assert.match(reply, /没有压缩|压缩失败/);
    assert.equal((await kit.sessions.get('chat:oc_g2'))?.sessionId, 'sid-a', 'unchanged');
  }
  assert.equal(kit.calls.length, calls + 1);
});
