// Environment check. `npm run doctor` prints one line per finding and exits non-zero when the
// instance cannot work at all. It never prints credential values.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { chatAreas } from '../src/app/agent-turn-runner.js';
import type { AppConfig } from '../src/config.js';
import type { AgentRegistry } from '../src/infra/agents/registry.js';

export interface DoctorDeps {
  config: AppConfig;
  registry: AgentRegistry;
  access: { snapshot(): { allowed_user_ids: string[]; allowed_chat_ids: string[] } };
  /** When given, chat-defaults.json is loaded and a broken file is reported. */
  chatDefaults?: { load(): Promise<void> };
  nodeVersion?: string;
  /** When given, scheduled jobs are counted and checked against the agents. */
  listJobs?: () => Promise<Array<{ id: string; name: string; type: 'prompt' | 'message'; agent: string; status: 'active' | 'paused' }>>;
}

const MIN_NODE_MAJOR = 22;

export async function runDoctor(deps: DoctorDeps): Promise<{ ok: boolean; lines: string[] }> {
  const { config, registry } = deps;
  const lines: string[] = [];
  let ok = true;
  const pass = (text: string): void => { lines.push(`OK    ${text}`); };
  const warn = (text: string): void => { lines.push(`WARN  ${text}`); };
  const fail = (text: string, fatal: boolean): void => {
    lines.push(`FAIL  ${text}`);
    if (fatal) ok = false;
  };

  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  if (Number(nodeVersion.split('.')[0]) >= MIN_NODE_MAJOR) pass(`Node ${nodeVersion}`);
  else fail(`Node ${nodeVersion}：需要 ${MIN_NODE_MAJOR} 或更高版本`, true);

  // loadConfig has already rejected missing credentials; report presence only, never the value.
  if (config.appId && config.appSecret) pass('飞书凭据已配置（LARK_APP_ID、LARK_APP_SECRET）');
  else fail('缺少飞书凭据：LARK_APP_ID 或 LARK_APP_SECRET', true);
  if (!config.ownerOpenId) warn('未配置 LARK_OWNER_OPEN_ID：/access 指令不可用');

  try {
    fs.mkdirSync(config.home, { recursive: true, mode: 0o700 });
    fs.accessSync(config.home, fs.constants.W_OK);
    pass(`数据目录可写：${config.home}`);
  } catch {
    fail(`数据目录不可写：${config.home}`, true);
  }

  if (deps.chatDefaults) {
    try {
      await deps.chatDefaults.load();
      pass('chat-defaults.json 可读');
    } catch (err) {
      fail(`chat-defaults.json 有问题，实例无法启动：${err instanceof Error ? err.message : String(err)}`, true);
    }
  }

  const statuses = registry.statuses();
  for (const status of statuses) {
    if (!registry.settings(status.id).enabled) {
      lines.push(`OFF   agent ${status.id}（${status.displayName}）：已在配置里关闭`);
      continue;
    }
    if (!status.available) {
      fail(`agent ${status.id}（${status.displayName}）不可用：${status.reason ?? '原因未知'}`, false);
      continue;
    }
    pass(`agent ${status.id} （${status.displayName}）${status.version ? ` ${status.version}` : ''} · 档位 ${status.sandbox}`);
    if (status.sandboxEnforcement === 'rules') warn(`agent ${status.id}：写入范围不是硬约束（该 agent 可以绕过自己的沙箱）`);
    if (!status.isolated) warn(`agent ${status.id}：继承用户全局配置（hooks、插件、MCP 会被加载）`);
    if (status.readDeny === 'none') warn(`agent ${status.id}：读得到 connector 的凭据、名单、会话记录和记忆文件，也读得到其他会话的附件和工作目录（这个 CLI 没有禁止读取的手段）`);
    if (status.sandbox === 'full-access') warn(`agent ${status.id}：档位为 full-access，可以读写本机任何文件并执行任何命令`);
  }
  if (!statuses.some((s) => s.available)) fail('没有任何可用的 agent', true);
  if (!chatAreas(config).includes(config.agentCwd)) {
    warn(`LARK_AGENT_CWD（${config.agentCwd}）包含用户主目录或数据目录，范围太大，无法整体禁止读取：各会话的工作目录可以互相读。请改成一个只给 connector 用的目录`);
  }

  const defaultStatus = registry.status(config.defaultAgent);
  if (!defaultStatus) warn(`LARK_DEFAULT_AGENT 指向未知的 agent：${config.defaultAgent}`);
  else if (!defaultStatus.available) warn(`LARK_DEFAULT_AGENT 指向的 agent 当前不可用：${config.defaultAgent}`);

  if (config.memoryEnabled) {
    const memoryAgent = registry.status(config.memoryAgent);
    if (!memoryAgent) warn(`LARK_MEMORY_AGENT 指向未知的 agent：${config.memoryAgent}，记忆归档会一直失败`);
    else if (!memoryAgent.available) warn(`LARK_MEMORY_AGENT 指向的 agent 当前不可用：${config.memoryAgent}，记忆归档会失败`);
    else {
      const summaryModel = registry.summaryModel(config.memoryAgent);
      const resolved = summaryModel ? registry.resolveModel(config.memoryAgent, summaryModel) : null;
      pass(`记忆：已开启，由 ${config.memoryAgent} 归档，${resolved ? `摘要用模型 ${resolved}` : '摘要用它的默认模型'}`);
    }
  } else {
    pass('记忆：已关闭');
  }

  const access = deps.access.snapshot();
  if (access.allowed_user_ids.length === 0 && access.allowed_chat_ids.length === 0) {
    warn('允许名单为空，任何能找到机器人的人都可以对话。建议先用 /access add user <open_id> 加入自己');
  } else {
    pass(`允许名单：${access.allowed_user_ids.length} 个用户，${access.allowed_chat_ids.length} 个群`);
  }

  if (!config.cronEnabled) {
    pass('定时任务：已关闭（LARK_CRON_ENABLED=false），已有的任务不会运行');
  } else if (deps.listJobs) {
    try {
      const jobs = await deps.listJobs();
      pass(`定时任务：已开启，共 ${jobs.length} 个，${jobs.filter((j) => j.status === 'active').length} 个启用`);
      for (const job of jobs) {
        if (job.status !== 'active' || job.type !== 'prompt') continue;
        if (!registry.status(job.agent)?.available) warn(`定时任务「${job.name}」（${job.id}）指定的 agent ${job.agent} 当前不可用，到点会失败并发出错误报告`);
      }
    } catch (err) {
      warn(`定时任务目录读取失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (config.agentRulesFile === null) pass('规则文件：已关闭');
  else if (fs.existsSync(config.agentRulesFile)) pass(`规则文件：${config.agentRulesFile}`);
  else warn(`规则文件不存在，新会话不会注入规则：${config.agentRulesFile}`);

  return { ok, lines };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Configuration is validated when it is first imported; a problem there is a finding, not a crash.
  let appConfig: AppConfig;
  try {
    ({ appConfig } = await import('../src/config.js'));
  } catch (err) {
    console.error(`FAIL  ${err instanceof Error ? err.message : String(err)}`);
    console.error('\ndoctor: 有必须先解决的问题（配置写在 <数据目录>/.env，默认 ~/.lark-connector/.env）');
    process.exit(1);
  }
  const { AgentRegistry } = await import('../src/infra/agents/registry.js');
  const { AccessControlStore } = await import('../src/infra/lark/runtime-access-control.js');
  const { ChatDefaultsStore } = await import('../src/infra/store/chat-defaults.js');
  const registry = new AgentRegistry(AgentRegistry.builtin(), appConfig);
  await registry.init();
  const access = new AccessControlStore(appConfig.accessControlConfigPath);
  let accessProblem: string | null = null;
  try {
    await access.load();
  } catch (err) {
    accessProblem = err instanceof Error ? err.message : String(err);
  }
  const { listAllJobs } = await import('../src/infra/jobs/job-store.js');
  const listJobs = async () => (await listAllJobs()).map((j) => ({ id: j.meta.id, name: j.meta.name, type: j.meta.type, agent: j.meta.agent, status: j.meta.status }));
  const { ok, lines } = await runDoctor({ config: appConfig, registry, access, chatDefaults: new ChatDefaultsStore(appConfig.chatDefaultsPath), listJobs });
  for (const line of lines) console.error(line);
  if (accessProblem) console.error(`FAIL  access-control.json 有问题，实例无法启动：${accessProblem}`);
  const healthy = ok && !accessProblem;
  console.error(healthy ? '\ndoctor: 可以启动' : '\ndoctor: 有必须先解决的问题');
  process.exit(healthy ? 0 : 1);
}
