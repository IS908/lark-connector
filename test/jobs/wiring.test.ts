// Jobs through the real channel: an agent's action creates a job, the scheduler runs it, the report reaches the chat.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, test } from 'node:test';
import type { NormalizedMessage } from '@larksuite/channel';
import { createApp, type App } from '../../src/bootstrap/app.js';
import { appConfig } from '../../src/config.js';
import { jobIdForName, listAllJobs, mutateJob, readJob } from '../../src/infra/jobs/job-store.js';
import { fakeAdapter } from '../helpers/fake-adapter.js';
import { okRun, type SpawnFn } from '../helpers/runner-kit.js';
import { until } from './kit.js';

beforeEach(() => { fs.rmSync(appConfig.jobsDir, { recursive: true, force: true }); });

async function makeApp(spawn: SpawnFn, over: Partial<typeof appConfig> = {}) {
  const a = fakeAdapter('a');
  const b = fakeAdapter('b');
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressMaxUpdates: 0, memoryEnabled: false, ...over };
  const app: App = await createApp({ config, adapters: [a, b], spawn, log: () => {} });
  const sent: Array<{ method: string; chatId?: string; content: string }> = [];
  const im = (app.channel.getClient() as any).im.v1;
  im.message.create = async (args: any) => { sent.push({ method: 'create', chatId: args?.data?.receive_id, content: String(args?.data?.content ?? '') }); return { data: { message_id: `om_c_${sent.length}` } }; };
  im.message.reply = async (args: any) => { sent.push({ method: 'reply', content: String(args?.data?.content ?? '') }); return { data: { message_id: `om_r_${sent.length}` } }; };
  im.messageReaction.create = async () => ({ data: { reaction_id: 'r' } });
  im.messageReaction.delete = async () => ({});
  return { app, a, b, sent };
}
let seq = 0;
const dm = (content: string, chatId = 'oc_jobs_dm'): NormalizedMessage => ({
  messageId: `om_jobs_${++seq}`, chatId, chatType: 'p2p', senderId: 'ou_jobs_user', content, rawContentType: 'text',
  mentionedBot: false, mentionAll: false, mentions: [], resources: [], createTime: Date.now(),
} as unknown as NormalizedMessage);
const writeActions = (env: Record<string, string>, actions: unknown[]): void =>
  fs.appendFileSync(env.LARK_ACTIONS_FILE, `${JSON.stringify({ version: 1, token: env.LARK_ACTIONS_TOKEN, type: 'lark_action_request', actions })}\n`);

test('an agent creates a job for the sender; the connector confirms it; when it comes due it runs and the report reaches the chat', async () => {
  let n = 0;
  const { app, a, sent } = await makeApp(async (opts) => {
    if (++n === 1) {
      writeActions(opts.invocation.env, [{ type: 'create_job', name: 'Morning digest', job_type: 'prompt', schedule: 'daily at 09:00', prompt: 'Summarise what changed.' }]);
      return okRun('sid-chat', 'I asked for the task to be created.');
    }
    return okRun('sid-job', 'Nothing changed overnight.');
  });
  await app.channel.handleSdkMessageEvent(dm('every morning at 9, tell me what changed'));
  await until(async () => (await listAllJobs()).length === 1, 'job file written');
  const [job] = await listAllJobs();
  assert.deepEqual([job.meta.created_by, job.meta.target_chat_id, job.meta.agent, job.meta.status], ['ou_jobs_user', 'oc_jobs_dm', 'a', 'active']);
  assert.match(a.requests[0].prompt, /"type":"create_job"/, 'the agent was told how to create a job');
  await until(() => sent.some((s) => s.content.includes('已创建定时任务')), 'confirmation posted to the chat');

  await mutateJob(job.meta.id, (j) => { j.runtime.next_run_at = new Date(Date.now() - 60_000).toISOString(); });
  await app.jobs!.scheduler.tick();
  await app.jobs!.scheduler.settled();
  const report = sent.find((s) => s.content.includes('Nothing changed overnight.'));
  assert.ok(report, 'report delivered');
  assert.deepEqual([report.method, report.chatId], ['create', 'oc_jobs_dm']);
  assert.match(report.content, new RegExp(`"a · Morning digest · ${job.meta.id} · 📊 13"`));
  assert.match(a.requests[1].prompt, /Summarise what changed\./);
  assert.equal(a.requests[1].resumeSessionId, null, 'the job did not continue the chat session');
  assert.equal((await readJob(job.meta.id))?.runtime.delivery_status, 'sent');
  assert.equal((await app.sessions.get('chat:oc_jobs_dm'))?.sessionId, 'sid-chat', 'the chat session is untouched by the job run');
});

test('run_job from a chat starts the job in the background and its report arrives', async () => {
  let n = 0;
  const { app, sent } = await makeApp(async (opts) => {
    n++;
    if (n === 1) { writeActions(opts.invocation.env, [{ type: 'create_job', name: 'Ping', job_type: 'message', schedule: 'every 2h', content: 'ping from the job' }]); return okRun('s1', 'created'); }
    writeActions(opts.invocation.env, [{ type: 'run_job', name: 'Ping' }]);
    return okRun('s1', 'running it');
  });
  await app.channel.handleSdkMessageEvent(dm('create a ping job', 'oc_jobs_run'));
  await until(async () => (await listAllJobs()).length === 1, 'job created');
  await app.channel.handleSdkMessageEvent(dm('run it now', 'oc_jobs_run'));
  await until(() => sent.some((s) => s.content.includes('ping from the job')), 'message job delivered');
  assert.ok(sent.some((s) => s.content.includes('已开始运行')));
  // Let the background run finish writing its state before the next test clears the directory.
  const [job] = await listAllJobs();
  await until(async () => !app.jobs!.runner.isRunning(job.meta.id) && (await readJob(job.meta.id))?.runtime.delivery_status === 'sent', 'run finished');
});

test('with scheduling turned off there are no job actions and no scheduler', async () => {
  const { app, a, sent } = await makeApp(async (opts) => {
    writeActions(opts.invocation.env, [{ type: 'create_job', name: 'X', job_type: 'message', schedule: 'every 2h', content: 'x' }]);
    return okRun('s', 'ok');
  }, { cronEnabled: false });
  assert.equal(app.jobs, null);
  await app.channel.handleSdkMessageEvent(dm('create a job', 'oc_jobs_off'));
  await until(() => sent.some((s) => s.content.includes('附加动作没有执行')), 'the action is refused');
  assert.doesNotMatch(a.requests[0].prompt, /create_job/);
  assert.equal((await listAllJobs()).length, 0);
});

test('a task created with the name of a deleted one does not find the old one\'s files, and deleting a task removes its directory', async () => {
  const id = jobIdForName('Reused name');
  const dir = path.join(appConfig.agentCwd, '_jobs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'left-by-the-old-task.txt'), 'private');
  let n = 0;
  const { app, sent } = await makeApp(async (opts) => {
    n++;
    if (n === 1) writeActions(opts.invocation.env, [{ type: 'create_job', name: 'Reused name', job_type: 'prompt', schedule: 'daily at 09:00', prompt: 'Report.' }]);
    if (n === 2) writeActions(opts.invocation.env, [{ type: 'delete_job', job_id: id }]);
    return okRun('sid-chat', 'done');
  });
  await app.channel.handleSdkMessageEvent(dm('create it'));
  await until(() => sent.some((s) => s.content.includes('已创建定时任务')), 'created');
  assert.equal(fs.existsSync(path.join(dir, 'left-by-the-old-task.txt')), false);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.txt'), 'from a run');
  await app.channel.handleSdkMessageEvent(dm('delete it'));
  await until(() => sent.some((s) => s.content.includes('已删除定时任务')), 'deleted');
  assert.equal(fs.existsSync(dir), false);
});

test('replying under a report continues that run with the task\'s agent; other messages and other runs are not affected', async () => {
  let run = 0;
  const { app, a, b, sent } = await makeApp(async (opts) => {
    if (opts.invocation.command === 'fake-a') {
      if (a.requests.length === 1) writeActions(opts.invocation.env, [{ type: 'create_job', name: 'Morning digest', job_type: 'prompt', schedule: 'daily at 09:00', prompt: 'Summarise what changed.', agent: 'b' }]);
      return okRun('sid-chat', 'chat answer');
    }
    const resumed = b.requests.at(-1)?.resumeSessionId;
    return resumed ? okRun(resumed, `follow-up answer in ${resumed}`) : okRun(`sid-run-${++run}`, `Report of run ${run}.`);
  });
  await app.channel.handleSdkMessageEvent(dm('every morning at 9, tell me what changed'));
  await until(async () => (await listAllJobs()).length === 1, 'job file written');
  const [job] = await listAllJobs();
  const runNow = async () => {
    await mutateJob(job.meta.id, (j) => { j.runtime.next_run_at = new Date(Date.now() - 60_000).toISOString(); });
    await app.jobs!.scheduler.tick();
    await app.jobs!.scheduler.settled();
  };
  const reportId = (text: string) => `om_c_${sent.findIndex((s) => s.content.includes(text)) + 1}`;

  await runNow();
  await runNow();
  const first = reportId('Report of run 1.');
  const second = reportId('Report of run 2.');

  const reply = (content: string, to: string, parent = to) => ({ ...dm(content), replyToMessageId: parent, rootId: to }) as unknown as NormalizedMessage;
  await app.channel.handleSdkMessageEvent(reply('why?', first));
  await until(() => sent.some((s) => s.content.includes('follow-up answer in sid-run-1')), 'answer under the first report');
  const firstReply = b.requests.at(-1)!;
  assert.deepEqual([firstReply.resumeSessionId, firstReply.cwd], ['sid-run-1', path.join(appConfig.agentCwd, '_jobs', job.meta.id)]);
  assert.match(firstReply.prompt, /\[Scheduled task follow-up\]/);

  // Deeper in the same chain: a reply to the answer, whose root is still the report.
  await app.channel.handleSdkMessageEvent(reply('and then?', first, 'om_r_some_answer'));
  await until(() => b.requests.filter((r) => r.resumeSessionId === 'sid-run-1').length === 2, 'second reply in the same conversation');
  assert.doesNotMatch(b.requests.at(-1)!.prompt, /\[Scheduled task follow-up\]/, 'said once');

  await app.channel.handleSdkMessageEvent(reply('what about this one?', second));
  await until(() => b.requests.at(-1)?.resumeSessionId === 'sid-run-2', 'the other run has its own conversation');

  const before = a.requests.length;
  await app.channel.handleSdkMessageEvent(dm('an ordinary message'));
  await until(() => a.requests.length === before + 1, 'the chat\'s own agent answers');
  assert.equal(a.requests.at(-1)!.resumeSessionId, 'sid-chat');

  await runNow();
  assert.equal(b.requests.at(-1)!.resumeSessionId, null, 'the next run starts from nothing');
  assert.match(b.requests.at(-1)!.prompt, /\[Scheduled task\]/);
});

/** One task created by the agent in the chat, already run once; returns what a test needs to reply under its report. */
async function appWithReport(over: { chatId?: string; chatType?: 'p2p' | 'group' } = {}) {
  const chatId = over.chatId ?? 'oc_jobs_dm';
  const kit = await makeApp(async (opts) => {
    const prompt = String(opts.invocation.stdin ?? '');
    if (opts.invocation.command === 'fake-a') {
      if (/please create/.test(prompt)) writeActions(opts.invocation.env, [{ type: 'create_job', name: 'Morning digest', job_type: 'prompt', schedule: 'daily at 09:00', prompt: 'Summarise what changed.', agent: 'b' }]);
      if (/please delete/.test(prompt)) writeActions(opts.invocation.env, [{ type: 'delete_job', name: 'Morning digest' }]);
      return okRun('sid-chat', 'chat answer');
    }
    return /\[Scheduled task\]/.test(prompt) ? okRun('sid-run', 'The report.') : okRun('sid-run', 'follow-up answer');
  });
  const { app, sent } = kit;
  await app.channel.handleSdkMessageEvent(dm('please create', chatId));
  await until(async () => (await listAllJobs()).length === 1, 'job file written');
  const [job] = await listAllJobs();
  await mutateJob(job.meta.id, (j) => { j.runtime.next_run_at = new Date(Date.now() - 60_000).toISOString(); });
  await app.jobs!.scheduler.tick();
  await app.jobs!.scheduler.settled();
  const reportId = `om_c_${sent.findIndex((s) => s.content.includes('The report.')) + 1}`;
  const reply = (content: string) => ({ ...dm(content, chatId), replyToMessageId: reportId, rootId: reportId }) as unknown as NormalizedMessage;
  return { ...kit, job, reportId, reply, chatId };
}

test('deleting a task ends the conversations under its reports: a later task of the same name is not reachable through them', async () => {
  const { app, a, b, sent, job, reportId, reply } = await appWithReport();
  assert.ok(await app.sessions.get(`chat:oc_jobs_dm:thread:${reportId}`));
  await app.channel.handleSdkMessageEvent(dm('please delete'));
  await until(async () => (await listAllJobs()).length === 0, 'job deleted');
  await until(async () => (await app.sessions.get(`chat:oc_jobs_dm:thread:${reportId}`)) === null, 'the report conversation is gone with the task');

  const [beforeA, beforeB] = [a.requests.length, b.requests.length];
  await app.channel.handleSdkMessageEvent(reply('why?'));
  await until(() => a.requests.length === beforeA + 1, 'an ordinary reply, answered by the chat\'s own agent');
  assert.equal(b.requests.length, beforeB);
  assert.notEqual(a.requests.at(-1)!.cwd, path.join(appConfig.agentCwd, '_jobs', job.meta.id));
  assert.equal(fs.existsSync(path.join(appConfig.agentCwd, '_jobs', job.meta.id)), false, 'the task directory is not brought back');
  assert.ok(sent.length > 0);
});

test('an emoji on a report, or on an answer under it, belongs to that report\'s conversation', async () => {
  const { app, a, b, sent, reportId, reply } = await appWithReport();
  await app.channel.handleSdkMessageEvent(reply('why?'));
  await until(() => sent.some((s) => s.content.includes('follow-up answer')), 'follow-up answered');
  const answerId = `om_r_${sent.findIndex((s) => s.content.includes('follow-up answer')) + 1}`;
  for (const messageId of [answerId, reportId]) {
    const [beforeA, beforeB] = [a.requests.length, b.requests.length];
    await app.channel.handleSdkReactionEvent({ action: 'added', messageId, emojiType: 'THUMBSUP', operator: { openId: 'ou_jobs_user' } } as any);
    await until(() => a.requests.length + b.requests.length === beforeA + beforeB + 1, 'reaction turn ran');
    assert.equal(a.requests.length, beforeA, `reaction on ${messageId === reportId ? 'the report' : 'the answer'} must not go to the chat's own agent`);
    assert.equal(b.requests.at(-1)!.resumeSessionId, 'sid-run');
  }
});

test('a job of someone who is allowed only through a group is paused once they have left it; someone allowed by name is not asked about', async () => {
  const { app } = await makeApp(async () => okRun('sid-job', 'report'));
  const { seedJob } = await import('./kit.js');
  const asked: string[] = [];
  (app.channel.getClient() as any).im.v1.chatMembers = {
    get: async (args: any) => { asked.push(args.path.chat_id); return { data: { items: [{ member_id: 'ou_still_here', name: 'Here' }], has_more: false } }; },
  };
  await app.access.mutate({ action: 'add', list: 'allowed_chat_ids', value: 'oc_team', updatedBy: 'test' });
  await app.access.mutate({ action: 'add', list: 'allowed_user_ids', value: 'ou_named', updatedBy: 'test' });
  const left = await seedJob({ meta: { name: 'Left', created_by: 'ou_left', target_chat_id: 'oc_team' } });
  const here = await seedJob({ meta: { name: 'Here', created_by: 'ou_still_here', target_chat_id: 'oc_team' } });
  const named = await seedJob({ meta: { name: 'Named', created_by: 'ou_named', target_chat_id: 'oc_named_dm' } });

  assert.equal((await app.jobs!.runner.run(left.meta.id, 'schedule')).status, 'skipped');
  assert.equal((await readJob(left.meta.id))?.meta.status, 'paused');
  assert.equal((await app.jobs!.runner.run(here.meta.id, 'schedule')).status, 'success');
  assert.equal((await app.jobs!.runner.run(named.meta.id, 'schedule')).status, 'success');
  assert.deepEqual(asked, ['oc_team'], 'Feishu was asked once, and only about the chat that grants access');
});
