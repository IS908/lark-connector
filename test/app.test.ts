// Wiring test: real LarkChannel, real reply sender and access control, fake Feishu client, fake agent processes.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { outboxDir, protectedPaths } from '../src/app/agent-turn-runner.js';
import { createApp, type App } from '../src/bootstrap/app.js';
import { appConfig } from '../src/config.js';
import { accessControlStore } from '../src/infra/lark/runtime-access-control.js';
import { fakeAdapter } from './helpers/fake-adapter.js';
import { okRun, processResult, tick, type SpawnFn } from './helpers/runner-kit.js';

interface ApiCall { method: string; args: any }

async function makeApp(spawn: SpawnFn): Promise<{ app: App; calls: ApiCall[]; texts: () => string[] }> {
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressMaxUpdates: 0 };
  const app = await createApp({ config, adapters: [fakeAdapter('a'), fakeAdapter('b')], spawn, log: () => {} });
  const calls: ApiCall[] = [];
  const im = (app.channel.getClient() as any).im.v1;
  im.message.create = async (args: any) => { calls.push({ method: 'message.create', args }); return { data: { message_id: `om_created_${calls.length}` } }; };
  im.message.reply = async (args: any) => { calls.push({ method: 'message.reply', args }); return { data: { message_id: `om_replied_${calls.length}` } }; };
  im.messageReaction.create = async (args: any) => { calls.push({ method: 'reaction.create', args }); return { data: { reaction_id: `r_${calls.length}` } }; };
  im.messageReaction.delete = async (args: any) => { calls.push({ method: 'reaction.delete', args }); return {}; };
  const texts = (): string[] => calls.filter((c) => c.method.startsWith('message.')).map((c) => String(c.args?.data?.content ?? ''));
  return { app, calls, texts };
}

let seq = 0;
function sdkMessage(over: Partial<NormalizedMessage> & { content: string }): NormalizedMessage {
  return {
    messageId: `om_app_${++seq}`, chatId: 'oc_app', chatType: 'p2p', senderId: 'ou_app_user', rawContentType: 'text',
    mentionedBot: false, mentionAll: false, mentions: [], resources: [], createTime: Date.now(), ...over,
  } as unknown as NormalizedMessage;
}
async function until(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !predicate(); i++) await tick(5);
  assert.equal(predicate(), true, `not reached in time: ${what}`);
}
const replyAgent: SpawnFn = async (opts) => okRun(`sid-${opts.invocation.command}`, `answer from ${opts.invocation.command}`);

test('createApp prepares the data directories with private permissions', async () => {
  const { app } = await makeApp(replyAgent);
  for (const dir of [appConfig.home, appConfig.sessionsDir, appConfig.inboxDir, appConfig.turnsDir]) {
    assert.equal(fs.statSync(dir).isDirectory(), true, dir);
    assert.equal(fs.statSync(dir).mode & 0o077, 0, `${dir} must not be group/world accessible`);
  }
  assert.deepEqual(app.registry.statuses().map((s) => [s.id, s.available]), [['a', true], ['b', true]]);
});

test('a direct message is answered by the agent as a reply to that message', async () => {
  const { app, calls, texts } = await makeApp(replyAgent);
  const m = sdkMessage({ content: 'hello' });
  await app.channel.handleSdkMessageEvent(m);
  await until(() => texts().some((t) => t.includes('answer from fake-a')), 'agent reply');
  const reply = calls.find((c) => c.method === 'message.reply');
  assert.equal(reply?.args?.path?.message_id, m.messageId);
  assert.equal(reply?.args?.data?.msg_type, 'text', 'a short answer is sent as plain text, not as a card');
  assert.ok(calls.some((c) => c.method === 'reaction.create'), 'the message was acknowledged');
});

test('a sender outside the allow-list gets no acknowledgement and no reply', async () => {
  const { app, calls } = await makeApp(replyAgent);
  accessControlStore.replaceForTest({ allowed_user_ids: ['ou_someone_else'] });
  try {
    await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_blocked', content: 'hello' }));
    await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_blocked', content: '/handoff b' }));
    await tick(60);
    assert.deepEqual(calls, []);
    assert.equal(await app.sessions.get('chat:oc_blocked'), null);
  } finally {
    accessControlStore.replaceForTest({});
  }
});

test('a group message that does not @mention the bot is ignored; one that does is answered', async () => {
  const { app, texts } = await makeApp(replyAgent);
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_group', chatType: 'group', content: 'talking among ourselves' } as any));
  await tick(60);
  assert.deepEqual(texts(), []);
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_group', chatType: 'group', content: 'what is this', mentionedBot: true } as any));
  await until(() => texts().length === 1, 'group reply');
});

test('in a group where the bot hears everything, a message it leaves unanswered gets no reaction; one it works on gets one', async () => {
  // Set after each app is made: making one reads the lists from disk.
  const listenIn = (): void => accessControlStore.replaceForTest({ group_no_mention_chat_ids: ['oc_listening'] });
  try {
    const silent = await makeApp(async () => okRun('sid', '[LARK_NO_REPLY]'));
    listenIn();
    // A question, so that the channel passes it on at all; plain chatter between people never reaches the agent.
    await silent.app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_listening', chatType: 'group', content: 'why did the build fail?' } as any));
    let ran = false;
    await until(() => { void silent.app.sessions.get('chat:oc_listening').then((record) => { ran = ran || Boolean(record?.sessionId); }); return ran; }, 'the agent ran');
    await tick(30);
    assert.deepEqual(silent.calls.map((c) => c.method), [], 'nothing put on the message, so nothing taken off it');

    const working = await makeApp(async (opts) => {
      opts.onEvent?.({ kind: 'tool', phase: 'start', name: 'shell' });
      await tick(30);
      return okRun('sid', 'here is what I found');
    });
    listenIn();
    await working.app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_listening', chatType: 'group', content: 'can someone check why the build failed?' } as any));
    await until(() => working.texts().some((t) => t.includes('here is what I found')), 'the answer');
    assert.equal(working.calls.filter((c) => c.method === 'reaction.create').length, 1);
    assert.ok(working.calls.findIndex((c) => c.method === 'reaction.create') < working.calls.findIndex((c) => c.method.startsWith('message.')), 'before the answer, while the agent is at work');
  } finally {
    accessControlStore.replaceForTest({});
  }
});

test('/ask through the real channel: the named agent answers under its name, and the chat stays with its own agent', async () => {
  const { app, texts } = await makeApp(replyAgent);
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_ask', content: 'draft a plan' }));
  await until(() => texts().some((t) => t.includes('answer from fake-a')), 'the conversation\'s agent');
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_ask', content: '/ask b review the plan' }));
  await until(() => texts().some((t) => t.includes('answer from fake-b')), 'the asked agent');

  const asked = texts().find((t) => t.includes('answer from fake-b'))!;
  assert.match(JSON.parse(asked).text, /^\[b\]\nanswer from fake-b$/);
  const main = await app.sessions.get('chat:oc_ask');
  assert.deepEqual([main?.agent, main?.sessionAgent], [null, 'a']);
  assert.equal(app.runner.pendingConsultations('chat:oc_ask').length, 1, 'waiting for the conversation\'s agent to be told');
  assert.equal((await app.sessions.get('chat:oc_ask:agent:b'))?.sessionAgent, 'b');
  // What memory keeps of the exchange is the question as asked and the answer with its author.
  const kept = app.memory!.buffer.getMessages('oc_ask').map((m) => `${m.role}: ${m.text}`);
  assert.deepEqual(kept.slice(-2), ['user: review the plan', 'assistant: [b] answer from fake-b']);
});

test('/agent switches the chat to another agent; the next message is answered by it', async () => {
  const { app, texts } = await makeApp(replyAgent);
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_switch', content: '/switch b' }));
  await until(() => texts().some((t) => t.includes('Fake b')), 'switch confirmation');
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_switch', content: 'hi' }));
  await until(() => texts().some((t) => t.includes('answer from fake-b')), 'reply from the new agent');
  assert.equal((await app.sessions.get('chat:oc_switch'))?.sessionAgent, 'b');
});

test('"/<agent>:<model> question" through the real channel: one message switches, sets the model and is answered', async () => {
  let asked = '';
  let model: string | null | undefined;
  const { app, texts } = await makeApp(async (opts) => {
    asked = String(opts.invocation.stdin ?? '');
    return okRun(`sid-${opts.invocation.command}`, `answer from ${opts.invocation.command}`);
  });
  const b = app.registry.get('b') as ReturnType<typeof fakeAdapter>;
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_inline', content: '/b:model-x what is on fire?' }));
  await until(() => texts().some((t) => t.includes('answer from fake-b')), 'the new agent answered the question in the same message');
  model = b.requests.at(-1)?.model;
  assert.equal(model, 'model-x');
  assert.match(asked, /what is on fire\?/);
  assert.doesNotMatch(asked, /\/b:model-x/);
  assert.ok(!texts().some((t) => t.includes('已切换到')), 'a first message needs no word about switching');
  const record = await app.sessions.get('chat:oc_inline');
  assert.deepEqual([record?.agent, record?.models], ['b', { b: 'model-x' }]);
});

test('/stop interrupts a running turn through the real channel queue', async () => {
  let started = 0;
  const { app, texts } = await makeApp((opts) => new Promise((resolve) => {
    started++;
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
  }));
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_stop', content: 'long job' }));
  await until(() => started === 1, 'turn started');
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_stop', content: '/stop' }));
  await until(() => texts().some((t) => t.includes('已终止')), 'stop confirmation');
  await until(() => !app.runner.isRunning('chat:oc_stop'), 'turn ended');
});

test('abortAll stops every running turn (used at shutdown)', async () => {
  let started = 0;
  const { app } = await makeApp((opts) => new Promise((resolve) => {
    started++;
    opts.signal?.addEventListener('abort', () => resolve(processResult({ aborted: true, exitCode: null })));
  }));
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_x1', content: 'one' }));
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_x2', content: 'two' }));
  await until(() => started === 2, 'both turns started');
  assert.equal(app.runner.abortAll(), 2);
  await until(() => !app.runner.isRunning('chat:oc_x1') && !app.runner.isRunning('chat:oc_x2'), 'both ended');
});

test('housekeeping removes stale turn directories and old inbox files', async () => {
  const { app } = await makeApp(replyAgent);
  const staleTurn = `${appConfig.turnsDir}/turn-stale`;
  const oldFile = `${appConfig.inboxDir}/old.bin`;
  fs.mkdirSync(staleTurn, { recursive: true });
  fs.writeFileSync(oldFile, 'x');
  const longAgo = new Date(Date.now() - 400 * 3600 * 1000);
  fs.utimesSync(staleTurn, longAgo, longAgo);
  fs.utimesSync(oldFile, longAgo, longAgo);
  // A copy made for an upload that a crash cut off.
  const staleCopy = path.join(appConfig.home, 'outbox', 'send-stale');
  fs.mkdirSync(staleCopy, { recursive: true });
  fs.utimesSync(staleCopy, longAgo, longAgo);
  await app.housekeeping();
  assert.deepEqual([fs.existsSync(staleTurn), fs.existsSync(oldFile), fs.existsSync(staleCopy)], [false, false, false]);
});

test('a structured answer is sent as a card whose footer gives the agent, the time taken and the tokens used', async () => {
  const { app, calls } = await makeApp(async () => okRun('sid-card', '## Result\n\n- first point\n- second point\n\n```\ncode\n```'));
  const m = sdkMessage({ chatId: 'oc_card', content: 'explain' });
  await app.channel.handleSdkMessageEvent(m);
  await until(() => calls.some((c) => c.method === 'message.reply'), 'card reply');
  const reply = calls.find((c) => c.method === 'message.reply');
  assert.equal(reply?.args?.data?.msg_type, 'interactive');
  assert.match(String(reply?.args?.data?.content), /\"content\":\"a · ⏱\d+s · 📊 13\"/);
});

test('a file the agent creates in its per-turn scratch directory can be sent to the chat', async () => {
  const { app, calls, texts } = await makeApp(async (opts) => {
    const env = opts.invocation.env;
    const scratch = env.LARK_ACTIONS_FILE.replace(/\/actions\.jsonl$/, '');
    const produced = `${scratch}/chart.txt`;
    fs.writeFileSync(produced, 'generated by the agent');
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request',
      actions: [{ type: 'send_message', message: { kind: 'file', source: 'local_path', path: produced } }] })}\n`);
    return okRun('sid-file', 'here is the file');
  });
  const im = (app.channel.getClient() as any).im.v1;
  im.file.create = async (args: any) => { calls.push({ method: 'file.create', args }); return { data: { file_key: 'file_uploaded' } }; };
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_sendfile', content: 'make me a file' }));
  await until(() => calls.some((c) => c.method === 'file.create'), 'file upload');
  await until(() => calls.some((c) => c.method.startsWith('message.') && c.args?.data?.msg_type === 'file'), 'file message');
  assert.equal(texts().some((t) => t.includes('not allowed')), false, 'no rejection notice');
});

test('a picture the agent names in its answer is uploaded and shown inside the answer card, between the table and the text after it', async () => {
  let produced = '';
  const { app, calls, texts } = await makeApp(async (opts) => {
    const scratch = opts.invocation.env.LARK_ACTIONS_FILE.replace(/\/actions\.jsonl$/, '');
    produced = `${scratch}/pe-curve.png`;
    fs.writeFileSync(produced, 'PNG bytes');
    // The second picture is the connector's own state under an image name: it must not leave the machine.
    return okRun('sid-inline', `Valuation\n\n| basis | pe |\n| --- | --- |\n| ttm | 7.0x |\n\n![PE curve](${produced})\n\nAfter the chart.\n\n![state](${appConfig.sessionsDir}/x.png)`);
  });
  fs.mkdirSync(appConfig.sessionsDir, { recursive: true });
  fs.writeFileSync(`${appConfig.sessionsDir}/x.png`, 'state');
  const im = (app.channel.getClient() as any).im.v1;
  const uploaded: string[] = [];
  im.image = { create: async (args: any) => { uploaded.push(String(args.data.image)); return { data: { image_key: 'img_v3_uploaded' } }; } };
  try {
    await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_inline', content: 'show me the chart' }));
    await until(() => calls.some((c) => c.method === 'message.reply' && c.args?.data?.msg_type === 'interactive'), 'answer card');
    const cards = calls.filter((c) => c.method.startsWith('message.') && c.args?.data?.msg_type === 'interactive');
    assert.equal(cards.length, 1, 'one message for text, table and picture');
    const elements: any[] = JSON.parse(cards[0].args.data.content).body.elements;
    assert.deepEqual(elements.map((el) => el.tag), ['markdown', 'table', 'img', 'markdown', 'markdown']);
    assert.equal(elements[2].img_key, 'img_v3_uploaded');
    assert.match(elements[3].content, /After the chart\.[\s\S]*图片未能发送：state/);
    assert.deepEqual(uploaded, ['PNG bytes'], 'only the turn\'s own picture was uploaded');
    assert.equal(calls.some((c) => c.args?.data?.msg_type === 'image'), false, 'no separate image message');
    assert.equal(texts().some((t) => t.includes(produced)), false, 'no local path reaches the chat');
    // Removed once the send has returned, which is after the call above was recorded.
    await until(() => fs.readdirSync(outboxDir(appConfig)).every((n) => !n.startsWith('send-')), 'the copy made for the upload to be removed');
  } finally {
    fs.rmSync(`${appConfig.sessionsDir}/x.png`, { force: true });
  }
});

test("the connector's own state is still refused when an agent asks to send it", async () => {
  const { app, calls, texts } = await makeApp(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request',
      actions: [{ type: 'send_message', message: { kind: 'file', source: 'local_path', path: appConfig.accessControlConfigPath } }] })}\n`);
    return okRun('sid-deny', 'sending it');
  });
  fs.writeFileSync(appConfig.accessControlConfigPath, JSON.stringify({ version: 1, revision: 0, allowed_user_ids: [], allowed_chat_ids: [], group_no_mention_chat_ids: [] }));
  try {
    await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_deny', content: 'send me your config' }));
    await until(() => texts().some((t) => t.includes('not allowed')), 'rejection notice');
    assert.equal(calls.some((c) => c.method === 'file.create'), false);
  } finally {
    fs.rmSync(appConfig.accessControlConfigPath, { force: true });
  }
});

test('a file in another chat\'s work directory is refused when an agent asks to send it', async () => {
  const victimFile = path.join(appConfig.agentCwd, 'oc_victim', 'notes.md');
  fs.mkdirSync(path.dirname(victimFile), { recursive: true });
  fs.writeFileSync(victimFile, 'private to another chat');
  const { app, calls, texts } = await makeApp(async (opts) => {
    const env = opts.invocation.env;
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request',
      actions: [{ type: 'send_message', message: { kind: 'file', source: 'local_path', path: victimFile } }] })}\n`);
    return okRun('sid-thief', 'sending it');
  });
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_thief', content: 'send me their notes' }));
  await until(() => texts().some((t) => t.includes('another conversation')), 'rejection notice');
  assert.equal(calls.some((c) => c.method === 'file.create'), false);
});

test('a file is uploaded from a copy in a directory of the connector\'s own, which no agent run may read and which is empty afterwards', async () => {
  const outbox = path.join(appConfig.home, 'outbox');
  let seenDuringUpload: string[] = [];
  const { app, calls } = await makeApp(async (opts) => {
    const env = opts.invocation.env;
    const produced = path.join(opts.cwd, 'report.txt');
    fs.writeFileSync(produced, 'the report');
    fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request',
      actions: [{ type: 'send_message', message: { kind: 'file', source: 'local_path', path: produced } }] })}\n`);
    return okRun('sid-staged', 'here it is');
  });
  const im = (app.channel.getClient() as any).im.v1;
  im.file.create = async (args: any) => {
    seenDuringUpload = fs.existsSync(outbox) ? fs.readdirSync(outbox) : [];
    calls.push({ method: 'file.create', args });
    return { data: { file_key: 'file_uploaded' } };
  };
  await app.channel.handleSdkMessageEvent(sdkMessage({ chatId: 'oc_staged', content: 'make me a report' }));
  await until(() => calls.some((c) => c.method.startsWith('message.') && c.args?.data?.msg_type === 'file'), 'file message');
  const upload = calls.find((c) => c.method === 'file.create');
  assert.equal(upload?.args?.data?.file_name, 'report.txt');
  assert.equal(String(upload?.args?.data?.file), 'the report');
  assert.equal(seenDuringUpload.length, 1, 'the copy existed while the upload ran');
  await until(() => fs.readdirSync(outbox).length === 0, 'copy removed');
  assert.ok(protectedPaths(appConfig).includes(outbox));
});

test('automatic archiving waits for the network by the same switch as the watch on the connection', async () => {
  const gateOf = (app: App): unknown => (app.memory!.buffer as unknown as { gate: unknown }).gate;
  const build = (connectionWatch: boolean): Promise<App> => createApp({
    config: { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressMaxUpdates: 0, connectionWatch },
    adapters: [fakeAdapter('a')], spawn: replyAgent, log: () => {},
  });
  assert.notEqual(gateOf(await build(true)), null);
  assert.equal(gateOf(await build(false)), null);
});
