# lark-connector 定时任务与交付（计划 3/3）Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 给 lark-connector 加上定时任务（用户通过对话创建，到点由指定的 agent 运行并把报告发到目标会话），并补齐交付文档。

**Architecture:** 任务定义和计划解析从参考项目移植；调度和运行用轻量实现：每个任务一个 JSON 文件，定时扫描，到点后通过已有的 `AgentTurnRunner.runOnce` 运行，报告先写盘再发送。不移植参考项目的 durable-run 内核。agent 通过已有的文件回传通道操作任务。

**Tech Stack:** 与计划 1、2 相同，新增依赖 `cron-parser ^5.10.0`（与参考项目一致）。

**Spec:** `docs/design/2026-12-04-multi-agent-design.md` 第 8.13 节（执行者必须同时读它）。参考项目：`~/workspace/codex-lark-plugin` v2.22.0，只读。

## Global Constraints

- 计划 1、2 的 Global Constraints 全部继续适用。`src/infra/jobs/` 不得出现具体 agent 名字，并加入架构检查的中性目录。
- 任务文件：`<数据目录>/jobs/{id}.json`，内容为 `{ meta, runtime }`，字段沿用参考项目的 `job-contracts.ts`，`meta` 增加 `agent: string`。目录 0700，文件 0600，写入用临时文件加改名。
- 计划写法与参考项目一致：`every Nm`（N 整除 60）、`every Nh`（N 整除 24）、`daily at HH:MM`、`weekdays at HH:MM`、`weekly on <mon..sun> at HH:MM`、5 段 cron 表达式。一次性写法（`once`、`now`、`tomorrow at`、具体日期）拒绝。
- 配置项：`LARK_CRON_ENABLED=true`、`LARK_CRON_SCAN_INTERVAL`（秒，默认 60，沿用参考项目名称）、`LARK_CRON_TIMEZONE`（已有）、`LARK_CRON_MAX_LATENESS_HOURS=6`、`LARK_CRON_MAX_JOBS_PER_USER=50`。
- 任务运行：一次性运行，全新会话，不续任何聊天会话；用任务记录的 agent 和模型；沙箱档位用该 agent 的配置；工作目录 `<数据目录>/workdir/_jobs/{id}`；**没有回传通道**（运行期间不能发消息、不能操作任务、不能写记忆）；全局同时只跑 1 个 prompt 任务，并计入并发上限。
- 重试：只有进程没启动起来的错误重试，最多 3 次，间隔 30、60、120 秒。其他失败直接出错误报告。
- 报告以卡片发到目标会话，页脚 `Source task: <name> · <job_id>`；失败也发错误报告。固定消息任务直接发文本，没有页脚。
- 目标会话不存在或无权限（飞书错误码 230001、99991672，HTTP 403、404）时，任务自动暂停。
- 可见性和归属与参考项目一致：单聊里看到自己创建的任务；群里看到目标是本群的任务；prompt 内容只有创建者能看；只有创建者能改、停、删、立即运行。
- 测试命令：`npm test`。

## Review Focus

1. **进程在任务运行中途被杀**：重启后这个任务不重跑，发一条「结果未知」的错误报告，下一次计划照常。（任务 3）
2. **报告已生成但发送前进程被杀**：重启后补发，且只发一次。（任务 4）
3. **停机很久后启动**：每个任务最多补最近一次，超过 6 小时的不补；不会一次补跑几十次。（任务 3）
4. **任务记录的 agent 不可用或被停用**：这次运行失败并发错误报告，不换别的 agent；任务保持启用。（任务 3）
5. **任务名、prompt、目标会话 id 里带路径分隔符、控制字符或像指令的文字**：任务 id 不能逃出任务目录；prompt 和任务名进入运行 prompt 时在不可信数据块里；目标会话 id 只接受合法格式。（任务 1、2、3）

---

## File Structure

```text
src/infra/jobs/              （任务定义和计划解析为移植）
  job-contracts.ts           任务和运行状态的类型
  job-timezone.ts            时区校验
  job-store.ts               读写任务文件、id 规则、计划解析、下次运行时间
  job-service.ts             创建、查看、修改、暂停、删除、合并；可见性和归属
src/app/job-scheduler.ts     扫描到期任务、补跑策略、启动时恢复
src/app/job-runner.ts        跑一个任务：运行 agent、写报告、投递
src/infra/actions/jobs.ts    任务类回传动作
docs/                        architecture.md、agents.md、configuration.md（生成）
test/jobs/*.test.ts
```

---

### Task 1: 任务定义、计划解析、存储

**Files:**
- Create（移植自参考项目 `src/job-contracts.ts`、`job-timezone.ts`、`job-store.ts`）: `src/infra/jobs/job-contracts.ts`、`job-timezone.ts`、`job-store.ts`
- Modify: `package.json`（`cron-parser`）、`src/config-schema.ts`、`src/config.ts`、`scripts/architecture-check.js`
- Test（移植自 `scripts/job-smoke.ts` 中与存储和计划有关的用例）: `test/jobs/job-store.test.ts`

**Interfaces:**
- Produces: `JobMeta`（参考项目字段 + `agent: string`；不含 `workspace_project`）、`JobRuntime`、`Job`；`sanitizeJobId`、`expandSchedule`、`computeNextRun`、`computeLatestDueRun`、`readJob`、`writeJob`、`mutateJob`、`deleteJob`、`listAllJobs`、`jobExists`、`createInitialJobRuntime`、`SUPPORTED_SCHEDULE_FORMAT_HINT`。`AppConfig` 新字段：`cronEnabled`、`cronScanIntervalSeconds`、`cronMaxLatenessHours`、`cronMaxJobsPerUser`、`jobsDir`。
- 修改点：配置导入路径；任务目录读 `appConfig.jobsDir`；写入 0600、临时文件加改名；去掉 `workspace_project`；读取旧文件时缺 `agent` 的回填为 `appConfig.defaultAgent`。

- [ ] **Step 1: 写失败的测试**：移植的用例，另加

```ts
test('every documented schedule form parses; one-off forms are rejected with the format hint', ...)
test('job ids come from the name, are at most 40 characters, and cannot leave the jobs directory', ...)   // '../../x'、含 NUL、纯符号名
test('a job file is 0600 and written atomically', ...)
test('a job without an agent field is read with the default agent', ...)
test('computeLatestDueRun returns the latest slot at or before now, in the job timezone', ...)
test('a corrupted job file is skipped by listAllJobs and reported, not thrown', ...)
```

- [ ] **Step 2–4:** 失败 → 移植 → `npm test` 通过
- [ ] **Step 5: 提交** `feat: job definitions, schedule parsing and store`

---

### Task 2: 任务管理（创建、查看、修改、暂停、删除）

**Files:**
- Create（移植自参考项目 `src/job-service.ts`）: `src/infra/jobs/job-service.ts`
- Test（移植自 `scripts/job-lifecycle-parity-smoke.ts` 和 `job-smoke.ts` 的管理用例）: `test/jobs/job-service.test.ts`

**Interfaces:**
- Produces: `createJob(input)`、`listVisibleJobs(input)`、`getVisibleJob(input)`、`updateJob(input)`、`deleteJob(input)`、`upsertJob(input)`、`jobVisibleToCaller`、`canReadJobBody`、`JobServiceError`（带 `code`）。`CreateJobInput` 含 `name`、`type: 'prompt' | 'message'`、`schedule`、`timezone?`、`prompt?` / `content?`、`targetChatId?`、`agent`、`model?`、调用者 `callerId`、所在会话 `chatId`、`chatIsPrivate`。
- 修改点：去掉审计日志、工作区项目相关代码；`agent` 必填并校验为注册表里存在的 id（由调用方传入校验函数 `isKnownAgent`）；每个用户的任务数上限 `cronMaxJobsPerUser`；目标会话 id 只接受 `oc_` 开头的合法格式。

- [ ] **Step 1: 写失败的测试**：移植的用例，另加「未知 agent 被拒」「超过每用户上限被拒」「别人不能改、停、删、看 prompt」「群里只列出目标是本群的任务」「修改定义才增加 revision」「目标会话 id 非法被拒」。
- [ ] **Step 2–4:** 失败 → 移植 → 通过
- [ ] **Step 5: 提交** `feat: job management with visibility and ownership rules`

---

### Task 3: 调度和运行

**Files:**
- Create: `src/app/job-scheduler.ts`、`src/app/job-runner.ts`
- Test（参考 `scripts/scheduler-smoke.ts`、`cron-run-admission-smoke.ts` 的用例）: `test/jobs/scheduler.test.ts`、`test/jobs/job-runner.test.ts`

**Interfaces:**
- Consumes: `AgentTurnRunner.runOnce`、`AgentRegistry`、任务存储和管理函数
- Produces:

```ts
export interface JobRunResult { status: 'success' | 'failed' | 'skipped'; report?: string; error?: string }
export class JobRunner {
  constructor(deps: { config: AppConfig; runner: AgentTurnRunner; registry: AgentRegistry; deliver: JobDelivery; log?: (line: string) => void; sleep?: (ms: number) => Promise<void> });
  run(jobId: string, trigger: 'schedule' | 'manual'): Promise<JobRunResult>;     // 同一任务已在运行 → skipped
  isRunning(jobId: string): boolean;
}
export class JobScheduler {
  constructor(deps: { config: AppConfig; jobRunner: JobRunner; now?: () => number; log?: (line: string) => void });
  start(): Promise<void>;        // 先做启动恢复，再开始定时扫描
  stop(): void;
  tick(): Promise<void>;         // 扫描一次；测试直接调用
}
```

- 运行流程（prompt 任务）：把 `runtime.run_status` 写成 `started` 并写盘 → `runOnce`（agent、模型、沙箱、工作目录见 Global Constraints）→ 把报告或错误写进 `runtime.report`、`report_type`，`delivery_status: 'pending'`，写盘 → 投递 → `delivery_status: 'sent'`。
- 运行 prompt：`[Scheduled task]` 说明（执行任务，把报告作为最终文本输出，不要自己发消息）+ 任务名和 prompt 各自包在不可信数据块里。
- 调度：`tick` 找出 `status === 'active'` 且 `next_run_at <= now` 的任务；**先把 `next_run_at` 推到下一个计划时刻并写盘，再运行**；同一任务仍在运行时不推进、不重复启动。
- 启动恢复：`run_status === 'started'` 的任务 → 标记失败，报告「上次运行时进程中断，结果未知」，投递，不重跑；`delivery_status === 'pending'` 且有报告的 → 补发一次；错过的计划 → 每个任务只补最近一次，且该时刻距今不超过 `cronMaxLatenessHours`，否则直接把游标推到下一次。
- agent 不可用：本次失败，出错误报告，任务保持启用。

- [ ] **Step 1: 写失败的测试**（假时钟、注入的 `spawn`、假投递）

```ts
test('a due job runs once on its own agent and model, read from the job, in a fresh session without an action channel', ...)
test('the cursor moves before the run: a crash during the run cannot cause a second run of the same slot', ...)
test('a job still running when its next slot arrives is not started twice', ...)
test('startup: a job left in "started" gets an outcome-unknown error report and is not re-run', ...)
test('startup: a pending report is delivered exactly once', ...)
test('startup after long downtime: only the latest missed slot runs, and only if it is at most 6 hours late', ...)
test('unavailable agent → error report; the job stays active', ...)
test('spawn failure is retried 3 times at 30, 60 and 120 seconds; other failures are not retried', ...)
test('the job name and prompt reach the agent inside untrusted blocks', ...)
test('paused jobs and message jobs: paused never runs; a message job sends its text without running an agent', ...)
test('only one prompt job runs at a time', ...)
test('manual run of a job that is running returns skipped', ...)
```

- [ ] **Step 2–4:** 失败 → 实现 → 通过
- [ ] **Step 5: 提交** `feat: light job scheduler and runner`

---

### Task 4: 报告投递

**Files:**
- Create: `src/app/job-delivery.ts`
- Test（参考 `scripts/cron-delivery-smoke.ts` 的用例）: `test/jobs/job-delivery.test.ts`

**Interfaces:**
- Produces: `export interface JobDelivery { deliver(job: Job, report: { type: 'job_result' | 'error_report' | 'job_message'; text: string }): Promise<{ status: 'sent' | 'failed' | 'target-gone'; error?: string }> }`；`createJobDelivery(deps: { sendReply })`。
- 行为：`job_result` 和 `error_report` 用卡片（`format: 'card'`），页脚 `Source task: <name> · <job_id>`；`job_message` 用纯文本；`routing: 'standalone'`；临时错误按 30 秒起、翻倍、上限 5 分钟重试最多 5 次；结果不明（超时、5xx）不重发；目标不存在或无权限返回 `target-gone`，调用方把任务暂停并记下原因。

- [ ] **Step 1: 写失败的测试**：卡片和页脚；错误报告含任务 id 和原因；纯文本任务；临时错误重试后成功；结果不明不重发；目标失效 → `target-gone` 且任务被暂停。
- [ ] **Step 2–4:** 失败 → 实现 → 通过
- [ ] **Step 5: 提交** `feat: job report delivery`

---

### Task 5: 任务类回传动作和接线

**Files:**
- Create: `src/infra/actions/jobs.ts`
- Modify: `src/infra/actions/action-channel.ts`（`ActionContext` 增加 `chatType`）、`src/app/handle-inbound-turn.ts`、`src/bootstrap/app.ts`、`src/index.ts`、`scripts/doctor.ts`
- Test（参考 `scripts/job-tools-smoke.ts`）: `test/jobs/job-actions.test.ts`、`test/jobs/wiring.test.ts`

**Interfaces:**
- Produces: `jobActionHandlers(deps: { registry; sessions; chatDefaults; config; jobRunner }): ActionHandler[]`，类型 `create_job`、`list_jobs`、`get_job`、`run_job`、`update_job`、`disable_job`、`delete_job`、`upsert_job`，动作形状与参考项目的 schema 一致。
- 行为：调用者是本轮的发送者；`create_job` / `upsert_job` 的 `agent` 和 `model` 取所在会话当时的值（动作里显式给出 `agent` 时校验后采用）；`run_job` 不等待运行结束，回复「已开始」；`list_jobs` 只返回概要，`get_job` 按归属决定是否返回 prompt。定时任务关闭时不注册这些动作。
- 接线：启动时 `scheduler.start()`，退出时 `stop()`；`doctor` 报告任务数量和调度是否开启。

- [ ] **Step 1: 写失败的测试**：每个动作一例；别人的任务不能改；创建时记录了会话当时的 agent 和模型；通过真实通道的一例（agent 写 `create_job` 动作 → 任务文件出现 → `tick` 到点运行 → 报告发到会话）；关闭时 prompt 里没有任务动作的用法。
- [ ] **Step 2–4:** 失败 → 实现 → 通过
- [ ] **Step 5: 提交** `feat: job actions and scheduler wiring`

---

### Task 6: 减少 agent 能读到的 connector 文件（尽力而为，以实测为准）

背景：agent 以本机用户身份运行，读得到 `<数据目录>/.env`（含 App Secret）、`memories/`、`sessions/`、`logs/`。计划 1、2 已阻止 agent 把这些文件**发到聊天里**，但没有阻止读取。

**Files:** Modify `src/ports/agent.ts`、三个适配、`src/app/agent-turn-runner.ts`、`scripts/doctor.ts`、`README.md`、`docs/verification.md`；Test `test/read-protection.test.ts`

- [ ] **Step 1: 实测**（真实 CLI，结果写进 `docs/verification.md`）：每种 agent 在默认档位下，能否通过参数或设置拒绝读取指定目录（claude：沙箱设置里的拒绝读取和读文件工具的权限规则；agy：权限拒绝规则；codex：是否有对应开关）。只读操作，在临时目录里用无关的测试文件验证。
- [ ] **Step 2:** `AgentTurnRequest` 增加 `deniedReadPaths: string[]`（connector 的 `.env`、名单、`sessions/`、`logs/`、`memories/`、`jobs/`、`privacy-rules.md`）；`AgentCapabilities` 增加 `readDeny: 'os' | 'rules' | 'none'`。适配里对实测有效的 agent 实现，写失败的测试再实现。
- [ ] **Step 3:** `doctor` 和启动日志对 `readDeny === 'none'` 的 agent 标 `WARN: 读得到 connector 的凭据和记忆文件`。README 的权限一节如实写明每种 agent 的情况。
- [ ] **Step 4:** `npm test` 通过；提交 `feat: deny agents read access to connector state where the CLI supports it`

---

### Task 7: 交付文档

**Files:** Create `docs/architecture.md`、`docs/agents.md`、`docs/configuration.md`（由 `scripts/gen-config-doc.ts` 从配置 schema 生成）；Modify `README.md`、`docs/verification.md`、`package.json`（`gen:docs`）

- [ ] **Step 1:** `docs/architecture.md`：分层、目录、一条消息从进到出的路径、会话和记忆和任务的归属、适配层接口、新增一种 agent 的步骤、架构检查拦什么。
- [ ] **Step 2:** `docs/agents.md`：三种 agent 各自的安装和登录检查、命令行参数对照、权限档位对照、已知限制、`npm run smoke -- <id>`。
- [ ] **Step 3:** `docs/configuration.md` 生成，并加一个测试保证它与 schema 同步。
- [ ] **Step 4:** README：定时任务一节；从零安装到跑起来的完整步骤；常见问题（没反应、agent 不可用、名单）。
- [ ] **Step 5:** 待 owner 处理的事项清单写进 `docs/verification.md` 末尾。提交 `docs: architecture, per-agent setup, configuration reference`。

---

### Task 8: 真实飞书验证（定时任务）

- [ ] **Step 1:** 用专用测试应用和独立数据目录启动。每种 agent 各建一个每分钟的任务（「every 1m」），确认到点运行并收到带页脚的报告卡片；暂停、修改计划、立即运行、删除各验证一次。
- [ ] **Step 2:** 运行中杀掉进程再启动 → 收到「结果未知」的错误报告，没有重跑。
- [ ] **Step 3:** 结果记入 `docs/verification.md`，做不到的如实标注。向 owner 汇报。

---

## Self-Review 结果

- **方案 8.13 覆盖**：任务定义和计划 → 任务 1；管理和可见性 → 任务 2、5；轻量调度的各项保证（不重复、游标先写盘、崩溃不重跑、报告补发、6 小时上限）→ 任务 3、4；agent 字段和不可用时的处理 → 任务 1、3；回传动作清单 → 任务 5。首版不做的（对话式控制、任务产出图片和文件、按任务指定项目目录、运行轨迹、旧卡片按钮）没有任务。
- **方案 8.9 和计划 1、2 留下的限制**（agent 读得到 `.env` 和记忆文件）→ 任务 6。
- **交付文档**（任务说明的交付形式第 4、5 项）→ 任务 7。
