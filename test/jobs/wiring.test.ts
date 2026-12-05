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
  const config = { ...appConfig, defaultAgent: 'a', agentRulesFile: null, progressMaxMessages: 0, memoryEnabled: false, ...over };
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
  assert.match(report.content, new RegExp(`Source task: Morning digest · ${job.meta.id}`));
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
