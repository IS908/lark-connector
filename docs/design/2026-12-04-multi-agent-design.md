# lark-connector 方案设计：飞书通道多 Agent 支持

- 状态：**owner 已确认**（2026-12-04）
- 日期：2026-12-04
- 参考项目：[`codex-lark-plugin`](https://github.com/IS908/codex-lark-plugin) v2.22.0（只读）

依据标注约定：**[实测]** 本机真实运行得到；**[help]** 来自本机 `--help` 输出；**[代码]** 读参考项目源码得到；**[推断]** 未验证。

---

## 1. 结论

1. 三种 agent CLI（`claude` 2.1.330、`codex` 0.170.0、`agy` 1.5.24）都能非交互运行、输出结构化事件流、按 id 续会话、选模型。**没有卡点** [实测]。
2. 做法：**移植参考项目里与 agent 无关的飞书核心链路（约 6000 到 7000 行），Codex 专属的约 8000 行不搬，换成新写的适配层和三个适配。**
3. 运行形态：**独立常驻进程**，不再作为某个 agent 的插件被拉起。
4. 适配只负责「拼命令行」和「翻译事件流」；进程管理、超时、会话记录、飞书收发都归通道主体。新增 agent 只加一个适配文件并注册。
5. agent 需要发图片、文件时，沿用参考项目的「往指定文件写一行 JSON」机制，不依赖 MCP。
6. 首版范围是 **B：核心对话 + 记忆 + 定时任务**（owner 已定）。
7. 记忆：存储、检索、隐私规则约 2300 行基本原样移植；三种 agent 共用同一份记忆。
8. 定时任务：**不搬参考项目的 durable-run 内核，做轻量调度**，用户可见行为与参考项目保持一致（见 8.13）。
9. 权限管理与参考项目一致（owner 已定，见 8.9）。

## 2. 目的

`codex-lark-plugin` 的飞书通道能力只服务 Codex。owner 希望同一套通道能力同时服务多种 agent，而不是每种 agent 各做一套。「同时支持」的定义（owner 原话）：**同一个运行实例里，不同会话可以用不同的 agent**。

## 3. 目标、非目标、反目标

**目标**
- 同一实例里，不同飞书会话（群、单聊、话题）可以分别使用 Claude / Codex / Antigravity，互不串会话、互不影响。
- 每种 agent 可以选模型；`agy` 可以选 neon。
- 新增一种 agent 的改动局限在适配层。
- 本机可装可用，文档齐备。

**非目标（首版）**
- 持久化续跑（continuation）、durable-run 内核、托管工作区、文档评论入口。
- 定时任务的周边能力：引用任务报告做对话式控制、任务产出图片和文件、按任务指定项目目录、运行轨迹查询。
- 为各 agent 打包插件或发布到任何 marketplace / npm。
- 推送远端、发版。

**反目标（做成这样算失败）**
- 通道主体里出现按 agent 名字分支的逻辑（`if agent === 'codex'`）。
- 会话串线：A 会话的上下文出现在 B 会话，或一个 agent 的会话 id 被另一个 agent 拿去续。
- 一个 agent 故障（未登录、CLI 缺失、卡死）拖垮其他会话。
- 调试影响本机正在运行的其他飞书 bot。
- 修改参考项目任何文件。

## 4. 约束

- 不安装、不升级全局软件（含三个 CLI 本身）。
- 飞书凭据不打印、不进日志、不进文档、不进提交。调试配置在仓库外：`~/.lark-connector-dev/.env`。
- 在独立分支开发（`feat/multi-agent-connector`），不推送。
- agent 子进程以 owner 身份在本机运行，面向飞书聊天用户，默认权限必须保守。

## 5. 参考项目梳理 [代码]

### 5.1 规模

| 分组 | 内容 | 行数 |
|---|---|---|
| 飞书收发、卡片、消息 | `channel`、`lark-transport*`、`reply-sender`、`feishu-card`、`sdk-channel-*` 等 | 约 6800 |
| 平台服务 | 队列、配置、身份、记忆、日志、实例锁等 | 约 6600 |
| MCP 工具面 | `tools.ts`、`tools/*` | 约 1700 |
| **Codex 专属** | `codex-*.ts` 17 个文件及 `profile-distillation`、`session-health` 等 | **约 8000** |
| 重功能 | `continuation/` 12053、`durable-run/` 5440、`cron/` 3332、托管工作区约 5850、任务调度约 1650 等 | 约 31000 |

合计约 54300 行。

### 5.2 与 Codex 绑定的耦合点

| 耦合点 | 参考项目做法 | 新项目处理 |
|---|---|---|
| 命令行 | `codex exec --json --color never --output-last-message <file> [--ignore-user-config] [--skip-git-repo-check] [--sandbox …] [--model …] [--add-dir …] [--image …] [resume <id>] -`，prompt 走 stdin | 归入 codex 适配 |
| 事件流 | 只从 `thread.started` 取会话 id；最终文本读 `--output-last-message` 文件；用量从 `turn.completed.usage` 取 | 归入 codex 适配，翻译成统一事件 |
| 会话续接 | 每个「群 + 话题」一个 JSON 文件，存 Codex session id；续接失败自动重开一次 | 会话记录归主体，增加 agent 字段；重开逻辑归主体 |
| action 回传 | 子进程往 `actions.jsonl` 写一行带 token 的 JSON，父进程在子进程退出后读取并执行；进度消息同理，父进程每 250ms 轮询 | **机制本身与 agent 无关**，移植并改名；首版保留发送、记忆、任务三类动作（清单见 8.13 末尾）；进度消息改由主体生成 |
| 模型切换 | `/model` 命令，存进会话 JSON，作用域为「群 + 话题」 | 保留，按 agent 分别记模型 |
| 沙箱和权限 | `--sandbox` 三档；重功能里还有命名权限配置、`approval_policy` 等 | 抽象成三档，由适配翻译；重功能不搬 |
| 图片输入 | `--image <path>` | 归入适配，各 agent 方式不同 |
| 打包分发 | `.codex-plugin/`、marketplace、`plugins/lark/runtime/`、`.mcp.json`，由 Codex 宿主拉起 | 不沿用，改为独立进程 |
| MCP | 只服务拉起插件的宿主 Codex 会话；**exec 子进程不加载 MCP** | 首版不提供 MCP |
| 记忆归档、画像提炼 | 直接调用 Codex exec；归档要求 agent 自己发起存记忆动作 | 改为通过适配做一次性运行，主体保存结果（8.12） |
| 定时任务运行 | 经 durable-run 内核调用 Codex exec；模型字段没有 agent 维度 | 轻量调度，通过适配运行；任务定义增加 agent 字段（8.13） |
| prompt 文案 | 多处写死 Codex 字样 | 改成中性文案，agent 名由适配提供 |

### 5.3 核心链路里要切开的反向引用

移植的「与 agent 无关」代码有 6 处引用了 Codex 或重功能模块，移植时要处理：

- `reply-sender.ts` → `codex-exec-metrics`（卡片页脚的用量统计）：改为依赖统一的用量类型。
- `reply-routing-policy.ts` → `codex-exec-error`（两个消息 id 判断函数）：函数搬到中性模块。
- `conversation-boundary.ts` → `codex-session-store`：首版不搬 `conversation-boundary`。
- `channel.ts`、`inbound-turn-pipeline.ts`、`lark-message.ts` → `cron/message-origin-store`（仅类型）：去掉。
- `channel.ts` → `doc-comment-inbound`、`memory-enricher`：首版去掉。
- `config-schema.ts`：只保留核心链路用到的配置项，重新定义 agent 相关配置。
- `channel.ts`、`reply-sender.ts`、`inbound-turn-pipeline.ts` 还引用了 `memory/buffer`、`memory/file`、`memory/profile-context-policy`、`job-thread`：首版去掉。`identity-session`、`turn-obligation`、`runtime-access-control` 随核心链路一起移植。

另有一处不是移植而是新写：参考项目只自动下载入站**图片**，入站**文件**靠 MCP 工具下载。新项目不提供 MCP，入站文件的自动下载要新写。

## 6. 三种 agent CLI 能力对照

### 6.1 对照表

| 能力 | claude | codex | agy |
|---|---|---|---|
| 非交互执行 | `-p` [实测] | `exec` [实测] | `-p` [实测] |
| 结构化事件流 | `--output-format stream-json --verbose` [实测] | `--json` [实测] | `--output-format stream-json` [实测] |
| 会话 id 出处 | `system/init.session_id` [实测] | `thread.started.thread_id` [实测] | `init.conversation_id` [实测] |
| 续会话 | `--resume <id>`，第二轮记得第一轮内容 [实测] | `exec resume <id>` [实测] | `--conversation <id>` [实测] |
| 最终文本 | `result.result` [实测] | 最后一个 `agent_message`，或 `--output-last-message` 文件 [实测] | `result.response` [实测] |
| 增量文本 | `assistant` 消息的 text 块 [实测] | `item.completed` 的 `agent_message` [实测] | `step_update.text_delta` [实测] |
| 工具调用事件 | `tool_use` / `tool_result` [实测] | `item.started/completed` 的 `command_execution` 等 [实测] | `step_update` 的 `step_type=tool` [实测] |
| 用量 | `result.usage` [实测] | `turn.completed.usage` [实测] | `result.usage` [实测] |
| 选模型 | `--model`，续会话时换成 haiku 生效 [实测] | `-m` 可用 [实测，仅用配置里的同一模型验证了参数] | `--model gemini-4-neon-low` 生效 [实测] |
| 列出模型 | 无对应命令 [help] | 无对应命令 [help] | `agy models`，能列出 neon [实测] |
| 权限与沙箱 | `--permission-mode` 加 `--allowedTools`；默认不放行 Bash。**系统级沙箱可用**：`--settings '{"sandbox":{"enabled":true,"allowUnsandboxedCommands":false}}'` 下，写工作目录外被拒（operation not permitted），写工作目录内成功 [实测] | `--sandbox read-only / workspace-write / danger-full-access`，系统级 [help]；`read-only` 下正常回复 [实测] | 默认模式直接执行写命令；`--sandbox` 会拦工作目录外的写入（`/tmp` 除外），**但 agent 可以自己带上绕过沙箱的参数重试并成功**；`--mode plan` 下 shell 命令被自动拒绝；`--settings` 里的权限拒绝规则按会话生效 [均为实测] |
| 配置隔离 | `--setting-sources project,local --strict-mcp-config`：hooks 0、MCP 0、登录正常，**用户级 CLAUDE.md 不再加载** [实测]。`--settings '{"disableAllHooks":true}' --strict-mcp-config`：hooks 0、MCP 0，CLAUDE.md 仍加载 [实测] | `--ignore-user-config` 下登录和 `-m` 正常 [实测] | `--settings <json>` 可按会话覆盖权限规则 [实测]；没有找到不加载全局配置的开关 |
| MCP 接入 | `--mcp-config` 每次调用单独指定 [help] | `codex mcp add` 全局注册 [help]；`-c` 覆盖 [推断] | `agy mcp add` 全局注册 [help] |
| 图片输入 | 路径写进 prompt，agent 用读文件工具看图，答对 [实测] | `--image <file>`，prompt 必须走 stdin；prompt 放在参数位置会被当成图片文件 [实测] | 路径写进 prompt，agent 用读文件工具看图，答对 [实测] |
| 额外可写目录 | `--add-dir` [help] | `--add-dir` [help] | `--add-dir` [help] |
| 扩展分发形态 | 插件（`--plugin-dir`、marketplace）[help] | 插件（`codex plugin`）[help] | 插件（`agy plugin install`，可从 claude 导入）[help] |

`neon` 在 agy 里对应一组模型 id：`gemini-4-neon-low / medium / high / xhigh` [实测]。

### 6.2 不支持或需降级的功能及处理

| 功能 | 问题 | 处理 |
|---|---|---|
| 图片输入 | 只有 codex 有专用参数 | 适配声明图片输入方式：`flag`（codex）或 `path-in-prompt`（claude、agy）。三者实测都能看图，无需降级 |
| 沙箱档位 | codex、claude 有系统级沙箱；agy 的沙箱 agent 可自行绕过 | 主体只认三档：只读、可写工作目录、全权限。适配声明自己支持哪几档、约束强度（系统级，或仅靠规则）并负责翻译。配置了某 agent 不支持的档位时，**该 agent 停用并在启动日志和 `/agent` 列表里说明原因，实例和其他 agent 照常**；不静默降级 |
| agy 的沙箱可被绕过 | `--sandbox` 下 agent 能自己绕过沙箱写到工作目录外 | agy 适配默认带 `--sandbox`，并在能力表、启动日志和 `doctor` 里标明「agy 的写入范围不是硬约束」。只读档用权限拒绝规则禁掉 shell 和写文件。owner 可单独把 agy 调成只读档 |
| 每次调用单独指定 MCP | codex、agy 主要靠全局注册 | 首版不依赖 MCP，agent 回传走文件通道 |
| 配置隔离 | 三者开关不同；agy 没有找到隔离开关 | claude、codex 默认隔离；agy 继承用户配置，文档和启动日志标明 |
| 列出模型 | 只有 agy 有命令 | `/model` 不带参数时显示当前模型和配置里的别名表；适配可选实现「列出模型」，实现了就一并显示 |
| 结构化最终输出 | 首版用不到 | 不做 |
| 持久化续跑、托管工作区 | 深度依赖 Codex 沙箱和权限配置 | 首版不做；后续若做，可先只在 codex 上支持 |

## 7. 做法对比

| | 做法 1：移植核心链路 + 新写适配层 | 做法 2：全新重写精简通道 | 做法 3：整仓复制后泛化 |
|---|---|---|---|
| 内容 | 搬约 6000 到 7000 行飞书核心链路，切掉 6 处反向引用，新写适配层 | 只借鉴卡片生成，其余从飞书 SDK 写起，约 2000 到 3000 行 | 5.4 万行全搬，逐处把 Codex 改成 agent |
| 好处 | 重试、回复路由、卡片、引用消息等踩过坑的逻辑都保留；改动范围清楚 | 代码最干净 | 功能一次对齐 |
| 代价 | 要读懂并裁剪搬来的代码 | 边界情况重新踩一遍，调试风险大 | 重功能在 claude、agy 上难以行为一致；工作量大一个量级；超出首版范围 |

**选择：做法 1。**（owner 已确认）

另外考虑过用 ACP 协议统一接入（`agy acp`），但从帮助看只有 agy 原生提供，三者不齐，放弃。

## 8. 设计

### 8.1 技术栈和目录结构

TypeScript / Node ESM（owner 已同意）。分层沿用参考项目方向：入口 → 应用 → 领域 → 端口 ← 基础设施，内层不依赖外层，并带一个机械检查脚本。

```text
src/
  index.ts                 入口，只做装配
  bootstrap/               配置加载、实例锁、进程生命周期
  app/                     用例：处理一轮消息、会话内指令、切换 agent、回复投递
  domain/                  纯模型：会话记录、统一事件、沙箱档位、指令解析
  ports/                   agent.ts、session-store.ts、transport.ts
  infra/
    lark/                  从参考项目移植：收发、卡片、回复、附件下载
    agents/
      registry.ts          适配注册表
      process-runner.ts    通用子进程执行：启动、超时、杀进程组
      claude.ts  codex.ts  agy.ts
    store/                 文件会话存储
    actions/               文件回传通道
    memory/                记忆存储、检索、隐私规则（移植）
    jobs/                  任务定义、调度、运行、结果投递
  config-schema.ts         配置项唯一来源
scripts/                   架构检查、假 agent、doctor
test/                      适配测试、链路测试、事件流样本
docs/                      方案、架构、配置、各 agent 安装步骤、验证记录
```

### 8.2 首版功能范围（范围 B，owner 已定）

纳入：
- 收消息：单聊，群里 @ 机器人，话题。
- 白名单、确认表情、每会话顺序排队。
- 三种 agent 执行，多轮续接。
- 回复：文本和卡片；长时间运行时的进度消息。
- 图片和文件：入站自动下载并交给 agent（文件下载为新写）；出站由 agent 通过回传通道发送。
- 引用消息上下文。
- 表情回应：用户给机器人的回复点表情，会触发一轮 agent，但不强制回复，agent 认为无需回应时保持沉默（owner 于 2026-12-04 确认）。
- 会话内指令：`/agent`、`/model`、`/new`、`/stop`、`/flush`、`/memory`、`/forget`、`/access`、`/help`。
- 记忆：对话缓冲、自动和手动归档成摘要、用户画像（公开和私密两层）、技能检索、按消息检索并注入、隐私规则（见 8.12）。
- 定时任务：通过对话创建、查看、修改、暂停、删除、立即运行；按计划运行并把报告发到目标会话（见 8.13）。
- 配置校验和 `doctor`（检查 Node 版本、配置、各 agent CLI 是否可用）。

后续再做：持久化续跑、托管工作区、文档评论（范围 C），以及第 3 节列出的定时任务周边能力。

### 8.3 代码复用方式

**移植（复制后修改）**，不抽公共包。理由：参考项目不能改，抽包就得动它；两个项目后续会各自演进。每个移植文件在文件头注明来源文件和参考项目版本，便于日后对照。

### 8.4 适配层接口

放在 `src/ports/agent.ts`，实现放在 `src/infra/agents/`。**适配无状态**；会话记录、进程、超时都归主体。

```ts
export type SandboxLevel = 'read-only' | 'workspace-write' | 'full-access';

export interface AgentCapabilities {
  resume: boolean;
  imageInput: 'flag' | 'path-in-prompt' | 'none';
  sandboxLevels: SandboxLevel[];        // 本 agent 能兑现的档位
  sandboxEnforcement: 'os' | 'rules';   // 系统级沙箱，或仅靠权限规则
  isolation: boolean;                   // 能否不加载用户全局配置
  listModels: boolean;
}

export interface AgentTurnRequest {
  prompt: string;
  cwd: string;
  resumeSessionId: string | null;
  model: string | null;                 // 已解析别名后的模型 id
  sandbox: SandboxLevel;
  imagePaths: string[];
  extraWritableDirs: string[];          // 回传通道目录等
  inheritUserConfig: boolean;
  scratchDir: string;                   // 主体为本轮准备的临时目录
  env: Record<string, string>;
}

export interface AgentInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
  stdin: string | null;
}

export type AgentEvent =
  | { kind: 'session'; sessionId: string; model?: string }
  | { kind: 'text'; text: string }
  | { kind: 'tool'; phase: 'start' | 'end'; name: string; summary?: string }
  | { kind: 'usage'; inputTokens?: number; cachedTokens?: number; outputTokens?: number }
  | { kind: 'result'; ok: boolean; text?: string; error?: string };

export interface AgentEventParser {
  push(stdoutLine: string): AgentEvent[];
  finish(exit: { code: number | null; stderrTail: string }): AgentEvent[];
}

export type AgentFailureKind = 'resume-invalid' | 'auth' | 'rate-limit' | 'unknown';

export interface AgentAdapter {
  readonly id: string;                  // 'claude' | 'codex' | 'agy' | ...
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  buildInvocation(req: AgentTurnRequest): AgentInvocation;
  createEventParser(req: AgentTurnRequest): AgentEventParser;
  classifyFailure(exit: { code: number | null; stderrTail: string; stdoutTail: string }): AgentFailureKind;
  probe(): Promise<{ available: boolean; version?: string; detail?: string }>;
  listModels?(): Promise<{ id: string; label?: string }[]>;
}
```

**一次性运行**：除了聊天轮次，主体还有四处需要「给一段 prompt，拿回最终文本」：记忆归档、画像提炼、定时任务、切换 agent 时的交接总结。它们都走同一个适配接口，只是不续会话（交接总结除外，它续旧会话）、不占用聊天会话记录。适配不需要为此多实现任何东西。

三个适配的命令行（细节以实测为准）：

| | 新会话 | 续会话 | 事件翻译要点 |
|---|---|---|---|
| claude | `claude -p --output-format stream-json --verbose [--model m] <权限参数> [--add-dir d]`，prompt 走 stdin | 加 `--resume <id>` | `system/init` → session；`assistant` 的 text 块 → text；`tool_use` / `tool_result` → tool；`result` → usage + result。忽略 `hook_*`、`ui_status`、`thinking_tokens`、`rate_limit_event` |
| codex | `codex exec --json --color never --skip-git-repo-check --sandbox s [-m m] [--add-dir d] [--image f] -` | `… resume <id> -` | `thread.started` → session；`agent_message` → text；其他 item → tool；`turn.completed` → usage + result |
| agy | `agy -p --output-format stream-json [--model m] <沙箱参数> [--add-dir d]` | 加 `--conversation <id>` | `init` → session；`step_update` 的 `text_delta` → text；`step_type=tool` → tool；`result` → usage + result |

**新增一种 agent 的步骤**
1. 新建 `src/infra/agents/<id>.ts`，实现 `AgentAdapter`。
2. 在 `registry.ts` 注册。
3. 录一份该 CLI 的事件流样本，加适配测试。
4. 在 `docs/agents.md` 写安装和配置步骤。

`app/`、`domain/`、`infra/lark/` 不需要改。架构检查脚本禁止这三处出现具体 agent 的名字。

### 8.5 会话如何选定 agent 和模型

**会话的键**：`chat:<chatId>` 或 `chat:<chatId>:thread:<threadId>`，与参考项目一致。

**选定 agent 的优先级**：会话内指令设定的值 > 配置里的按群默认 > 配置里的全局默认。

**会话记录**（每个键一个 JSON 文件，原子写入）：

```json
{
  "key": "chat:oc_xxx:thread:omt_xxx",
  "agent": "claude",
  "sessionId": "…",
  "cwd": "/…/workdir",
  "models": { "claude": "claude-sonnet-5-5", "agy": "gemini-4-neon-high" },
  "pendingHandoff": { "from": "codex", "summary": "…", "createdAt": 0 },
  "updatedAt": 0
}
```

`sessionId` 只属于当前 `agent` 和当前 `cwd`。切换 agent 或工作目录变化时清空，杜绝拿一个 agent 的会话 id 去续另一个。

**指令**

| 指令 | 行为 |
|---|---|
| `/agent` | 显示当前 agent 和可用 agent 列表 |
| `/agent <id>` | 切换，交接模式（默认） |
| `/agent <id> --fresh` | 切换，直接切，不继承上下文，并明确提示 |
| `/model` | 显示当前模型和可用别名 |
| `/model <名字>` | 设定当前 agent 的模型，支持别名 |
| `/model reset` | 恢复该 agent 的默认模型 |
| `/new` | 先把缓冲的对话归档进记忆，再让当前 agent 开新会话，并把归档摘要带给新会话（与参考项目一致） |
| `/stop` | 终止本会话正在运行的这一轮 |
| `/flush` | 把缓冲的对话立即归档进记忆，会话不变 |
| `/memory` | 显示机器人记住的关于我的内容，每条带编号 |
| `/forget <编号>` | 删除一条记忆；可选同时加入隐私规则 |
| `/access` | 查看和增删名单，仅 owner 可用 |
| `/help` | 指令说明 |

指令不进消息队列，收到即处理。本会话有一轮正在运行时：`/stop` 立即终止它；`/agent`、`/model`、`/new` 回复「当前有任务在运行，请先 `/stop`」，不排队等待。

**切换时上下文的处理（owner 定的两种模式）**
- **交接**：先让旧 agent 在原会话里跑一轮固定的总结指令，得到交接摘要；然后切到新 agent，开新会话；用户的下一条消息前面附上这段摘要。摘要按不可信数据包裹后注入。
- **直接切**：新 agent 开新会话，不继承上下文，回复里明确说明。
- 交接失败或超时（默认 120 秒）时，自动退回直接切，并告诉用户。
- 默认模式可配置（`handoff` 或 `fresh`），默认 `handoff`。
- 切换时缓冲的对话同时归档进记忆：交接模式下直接用旧 agent 的总结作为归档摘要，不多跑一轮；直接切模式下在后台按普通归档处理。
- 两种模式下新 agent 都是**新会话**。切回原 agent 时也开新会话，不续它之前的旧会话。（这比「切回来能续上原会话」更简单，也与 owner 的描述一致。）

**模型别名**：配置里按 agent 给别名表，例如 agy 的 `neon` → `gemini-4-neon-high`。不在别名表里的名字原样传给 CLI。模型按 agent 分别记，切换 agent 后各用各的。

**谁可以切换**：能和机器人对话的人都可以切换所在会话的 agent 和模型，与参考项目 `/model` 的规则一致。

### 8.6 并发、资源、故障隔离

- **会话内**：同一个键的消息顺序处理（移植参考项目的队列）。
- **全局**：同时运行的 agent 进程数有上限（默认 4），每种 agent 另有上限（默认 2）。超出时排队，不拒绝。
- **进程**：每轮一个子进程，独立进程组。超时（默认 600 秒）先 SIGTERM，5 秒后 SIGKILL，作用于整个进程组。
- **故障隔离**：
  - 启动时逐个探测 agent（`probe`）。不可用的 agent 标记为停用，其他照常；用户切到停用的 agent 时得到明确提示。
  - 单轮失败只影响该轮：回复用户错误摘要，不影响其他会话。
  - 续会话失败（`resume-invalid`）自动开新会话重试一次，并告诉用户上下文已重置。
  - 认证失效（`auth`）回复用户需要 owner 重新登录该 CLI，不重试。
- **工作目录**：默认是数据目录下的草稿目录 `workdir/`，所有会话共用。owner 可在配置里给某个群指定工作目录（例如某个真实项目）。首版没有会话内切换目录的指令。工作目录记入会话记录，变化时开新会话。

### 8.7 会话、记忆、定时任务的归属

- **会话**：属于「群 + 话题」，同一时刻只绑定一个 agent。
- **记忆**：属于用户和群，**不属于 agent**，三种 agent 共用同一份。归档和画像提炼由配置指定的一个 agent 执行，默认是全局默认 agent。
- **定时任务**：任务定义里记录 agent 和模型，创建时取所在会话当时的值；每次运行都是全新会话，不占用聊天会话。

### 8.8 agent 回传动作

移植参考项目的文件通道，改成中性命名：

- 主体为每轮建一个目录，生成一次性 token，通过环境变量（`LARK_ACTIONS_FILE`、`LARK_ACTIONS_TOKEN`）和 prompt 里的说明交给 agent。
- agent 往文件追加一行 JSON。主体校验 token 和格式，拒绝任何身份字段（身份只从飞书事件得出）。
- 首版动作清单见 8.13 末尾。发送类动作是 `send_message`（图片、文件、图文混排），可发送的本地路径规则与参考项目一致。主体在子进程退出后读取并执行动作，每轮最多 5 个，与参考项目一致。
- **进度消息不走文件通道**，由主体根据统一事件流里的工具调用事件生成（见 8.11）。参考项目的做法是让 agent 自己写进度文件，那套提示词是为 Codex 调的，在 claude、agy 上没有验证过。
- 该目录通过各 agent 的 `--add-dir` 设为可写。沙箱为只读档时没有回传通道，只能回文本。

### 8.9 配置隔离和权限默认值

- **隔离**：默认不加载 owner 的全局配置、hooks、插件、MCP。claude 用 `--setting-sources project,local --strict-mcp-config`，codex 用 `--ignore-user-config`，两者实测登录正常。agy 没有找到隔离开关，继承用户配置并标明。可按 agent 配置成继承。不使用 claude 的 `--bare`：它不读登录凭据，也不加载 CLAUDE.md。
- **owner 的全局安全红线**：`~/.claude/CLAUDE.md` 写明对本机所有 Claude Code 会话生效（含无头）。隔离后 claude 不再自动加载它 [实测]，codex、agy 本来就读不到。所以主体提供一个「规则文件」配置项，内容在每个新会话开头注入给**三种 agent**，做法统一；默认指向 `~/.claude/CLAUDE.md`，可改可关。（这是我的决定，请 owner 留意。）
- **权限管理与参考项目一致（owner 决定）**：
  - **谁能对话**：数据目录下的 `access-control.json` 维护三张名单：允许的用户、允许的群、免 @ 的群。用户或群任一命中即放行。**两张允许名单都为空时放行所有人**（参考项目行为）。群里默认要 @ 机器人，免 @ 名单里的群除外。
  - **owner**：配置项指定 owner 的 open_id。`/access`（查看、增删名单）只有 owner 能用。
  - **身份只从飞书事件得出**：agent 回传的动作里出现身份字段一律拒绝。
  - **沙箱默认档位**：「可写工作目录」，三档可配，与参考项目的默认值一致。agent 在这一档可以跑命令，写入限于工作目录。
  - **三种 agent 的约束强度** [实测]：codex 和 claude 在这一档有系统级沙箱，写工作目录外会被拒。agy 的沙箱 agent 可以自行绕过，不是硬约束；按参考项目的行为仍放开，但在能力表、启动日志和 `doctor` 里标明，owner 可单独把 agy 调成只读档。
- **比参考项目多做的两点**（不改变上面的行为）：
  - 飞书凭据不传给 agent 子进程（参考项目是整份环境变量传入）。
  - 两张允许名单都为空时，`doctor` 和启动日志给出醒目提示，安装文档建议首次启动前先配名单。

### 8.10 配置、数据目录、安装分发

- **数据目录**：默认 `~/.lark-connector/`，可用环境变量 `LARK_CONNECTOR_HOME` 改（调试用 `~/.lark-connector-dev/`）。下含 `.env`、`sessions/`、`inbox/`、`workdir/`、`logs/`。
- **配置项**：唯一来源 `src/config-schema.ts`，`.env.example` 和配置文档由它生成。主要项：飞书凭据、白名单、默认 agent、按群默认 agent、各 agent 的命令名 / 默认模型 / 别名表 / 沙箱档位 / 是否继承用户配置 / 并发上限、切换模式、超时。
- **安装**：克隆仓库 → `npm ci` → 写配置 → `npm run doctor` → `npm start`（或 `scripts/start.sh` 在 tmux 里常驻）。
- **各 agent 的安装**：connector 自己是宿主，各 agent 只需 CLI 已安装并登录。首版不给任何 agent 打包插件。
- **单实例**：按飞书应用 id 加实例锁，防止同一应用重复建连。

### 8.11 用户在飞书里看到什么

- 收到消息：机器人加确认表情；回复后撤销。
- **最终回复**：一条文本或卡片，内容是 agent 的最终文本。卡片页脚显示 agent 名、模型、用量。
- 中间文本不单独发出。
- **进度消息**：一轮运行超过 30 秒还没结束时，主体根据最近的工具调用事件发一条简短进度（例如「正在执行命令」），每轮最多 3 条，间隔不少于 15 秒。首版发新消息，不做卡片原地更新。
- 出错：一条说明原因的回复（超时、未登录、agent 不可用、已重置上下文等）。

### 8.12 记忆

**参考项目的做法** [代码]
- 落盘：`profiles/{open_id}/public.md` 和 `private.md`（每行一条事实）、`episodes/{chat_id}/…md`（对话摘要，可按话题分目录）、`skills/{名字}.md`、`privacy-rules.md`。
- 写入：用户消息和机器人回复先进内存缓冲（按群）。闲置 3 小时自动归档，或 `/flush`、`/new` 手动归档。归档是让 agent 写一段摘要存成 episode。画像提炼默认关闭，开启后从若干 episode 提炼出公开和私密两层画像。agent 也可以在对话中主动存记忆。
- 读取：每条入站消息按关键词和新近程度检索 episode（每个范围最多 2 条）和技能，加上发送者的画像，拼进 prompt。单聊带私密层；群里只带公开层和发送者自己的私密层。30 分钟内没变化的内容不重复注入。
- 隐私三层：代码里的硬规则、用户维护的规则文件、模型判断。写入前拦截疑似凭据。
- 只有两处调用 agent：归档和画像提炼。其余都是确定性代码。

**新项目怎么做**
- **移植**：存储、缓冲、检索注入、去重、隐私规则、画像策略，约 2300 行，基本原样搬。落盘格式不变，放在数据目录的 `memories/` 下。
- **归档改成「拿回文本由主体保存」**。参考项目把归档当成一轮完整聊天来跑：可写沙箱、所有动作可用，并且要求 agent 自己发起 `save_memory` 动作，没发起就算失败。新项目用一次性运行：只读档、没有回传通道，agent 输出摘要，主体把它存成 episode。三种 agent 行为一致，也更安全。
- **画像提炼**同样用一次性运行、只读档，输出 JSON。默认关闭，与参考项目一致。解析失败时参考项目会把整段输出当成一条私密事实存下来；新项目改为丢弃并记日志。
- **由哪个 agent 执行**：配置项「记忆 agent」，默认是全局默认 agent，用它的默认模型。该 agent 不可用时归档失败，缓冲保留，下次再试。
- **agent 主动存记忆**：保留 `save_memory` 回传动作。
- **`/memory` 和 `/forget`**：参考项目里「你记得我什么」和「忘掉这条」只做成了 MCP 工具，Codex 子进程加载不到，在飞书里实际用不了。新项目做成两条指令，由主体直接处理，不经过 agent。（我的决定。）
- **多 agent 下要改的两处**：
  - 去重依赖「同一个续接的会话已经见过这段内容」。新项目在开新会话、切换 agent、`/new` 时清空该会话的去重状态。
  - 参考项目的自动归档不走会话队列，可能和正在进行的对话重叠。新项目让归档进队列，并计入并发上限。
- **会话边界**：`/new` 产生的交接摘要、群里的画像可见性绑定，参考项目存在 Codex 会话记录里。新项目存在自己的会话记录里（8.5），与切换 agent 的交接共用同一套字段。
- **首版不做**：`save_skill`（参考项目里也只是 owner 专用的 MCP 工具）。已有的技能文件仍会被检索。

**实现后的补充（2026-12-04）**
- 归档没有进会话队列：它作为一次性运行计入并发上限，但不占用聊天会话的队列，因为它不读写任何 agent 会话。
- 记忆的话题范围与会话一致：只有真正的话题（`omt_…`）才有独立的摘要；引用回复算在群的范围里。
- 摘要如果被凭据过滤清空，就不保存，对应的对话也不再重试归档。
- 记忆目录和隐私规则文件不能被 agent 发到聊天里。
- 「群里换了说话的人就重开 agent 会话」这个判断放在每个会话自己的执行队列里做，和这一轮的执行是同一个排队。放在外面会被并发的消息绕过。
- 群里切换 agent 时不让旧 agent 写交接总结：它的会话可能见过某个成员的私密画像。改为根据群里实际说过的话整理摘要。单聊仍由旧 agent 总结。
- 「不要透露私密画像」这类约束由通道以规则的形式放进 prompt，不和记忆内容混在同一个不可信数据块里。
- 技能以文本形式放进 prompt，不给 agent 技能目录的访问权。
- 缓冲满 200 条就归档，不只靠闲置超时；归档一直失败时每个群最多保留约 1000 条。
- `/new` 归档期间会话处于占用状态，这期间来的消息等它完成后在新会话里处理。

### 8.13 定时任务

**参考项目的用户可见行为** [代码]
- 任务定义：每个任务一个 JSON 文件，含名称、类型（prompt 任务或固定消息任务）、计划、时区、目标会话、模型、状态（启用或暂停）、创建者。
- 计划写法：`every 30m`、`every 2h`、`daily at 09:00`、`weekdays at 09:00`、`weekly on mon at 09:00`，或 5 段 cron 表达式。不支持一次性任务。
- 管理方式：用户用自然语言说，agent 通过回传动作创建、列出、查看、修改、暂停、删除、立即运行。没有专门的斜杠指令。
- 可见性：单聊里看到自己创建的任务；群里看到目标是本群的任务。只有创建者能改、停、删、运行。
- 运行：prompt 任务每次在全新会话里跑 agent，运行期间不允许发消息和操作任务。报告以卡片发到目标会话，页脚标明来源任务。失败时发错误报告。固定消息任务直接发文本。
- 目标会话不存在或无权限时，任务自动暂停。

**两种做法**

| | A：搬 durable-run 内核 + `cron/` | B：轻量调度（推荐） |
|---|---|---|
| 规模 | 裁剪后约 7000 到 7500 行，另加约 600 行动作处理 | 约 1500 到 2000 行 |
| 存储 | SQLite（`node:sqlite`，需要 Node 24.15 以上）+ 任务 JSON | 只有任务 JSON |
| 同一时刻不重复运行 | 数据库唯一索引 | 进程内登记 + 任务文件里的运行状态 |
| 同一计划时刻只运行一次（跨重启） | 幂等键 | 先把计划游标写盘再执行 |
| 运行中崩溃 | 标记结果未知，发错误报告，不重跑 | 相同：启动时发现「运行中」的任务，标记失败并发错误报告，不重跑 |
| 报告已生成但没发出就崩溃 | 事务性发件箱，重启后补发 | 报告先写进任务文件再发送，重启后补发 |
| 多进程抢同一任务 | 租约保证安全 | 不支持；靠实例锁保证只有一个进程 |
| 额外代价 | 内核与持久化续跑、托管工作区的接线要切开；数据库迁移脚本里约 900 行是给续跑用的 | 少数极端时序下保证弱于 A，例如写盘中途断电 |

**选 B。** 内核的大部分复杂度服务于多进程租约和持久化续跑，这两样首版都没有。B 在单进程下能覆盖上表所有用户可见的保证。调度和运行状态放在一个端口后面，以后要换成内核不影响其他部分。

**新项目怎么做**
- **任务定义**沿用参考项目的字段，增加 `agent`。`agent` 和 `model` 在创建时取所在会话当时的值；`model` 为空表示用该 agent 的默认模型。
- **管理方式**与参考项目一致：agent 通过回传动作操作任务，可见性和归属规则不变。
- **运行**：到点后按任务记录的 agent 做一次性运行，沙箱档位用该 agent 的配置。运行期间屏蔽发消息和任务类动作。prompt 任务全局同时只跑 1 个，并计入并发上限。
- **任务记录的 agent 不可用时**：本次运行失败并发错误报告，不换别的 agent 顶替。
- **重试**：只有进程没启动起来的错误重试（最多 3 次，间隔 30、60、120 秒）。发送报告遇到临时错误按退避重试；结果不明的发送不重发。
- **错过的运行**：启动时每个任务只补最近一次。**超过 6 小时的不补**（可配置）。参考项目没有这个上限，三天前错过的任务会在启动时立刻跑；更早的 claude-lark-plugin 有 6 小时上限。这里取 6 小时。（我的决定。）
- **首版不做**：引用任务报告后说「暂停」「再跑一次」的对话式控制、任务产出的图片和文件、按任务指定项目目录、运行轨迹查询、旧卡片上的按钮。

**回传动作清单（首版）**：`send_message`、`save_memory`、`create_job`、`list_jobs`、`get_job`、`run_job`、`update_job`、`disable_job`、`delete_job`、`upsert_job`。

## 9. 测试和验证

**自动化测试**
- 适配测试：用录下来的真实事件流样本，检查每个适配的命令行拼装和事件翻译。
- 进程执行测试：用假 agent 脚本覆盖超时、杀进程、非零退出、续会话失败后重开。
- 会话和指令测试：选定优先级、切换两种模式、模型别名、`/new`。
- 链路测试：用假的飞书收发端跑通「收消息 → 排队 → 执行 → 回复」，并验证三个会话各用一种 agent 时互不串线。
- 记忆测试：存储和检索、两层画像的可见性、隐私规则、归档成功和失败、去重在开新会话后重置。
- 定时任务测试：计划解析、到点运行、不重复运行、错过补跑和 6 小时上限、运行中崩溃后的恢复、报告补发、可见性和归属。
- 架构检查：分层方向；主体里不出现具体 agent 名字。
- 类型检查。

**真实飞书验证**（调试阶段，结果记入 `docs/verification.md`）
- 每种 agent：收消息 → 执行 → 回文本；多轮续上下文；换模型（agy 用 neon）；图片进、图片出；文件出；进度消息；超时；`/new`。
- 同一实例三个会话各用一种 agent 同时工作。
- 切换 agent：交接、直接切、交接失败回退。
- 记忆：`/flush` 后新会话能用上之前的内容；`/memory`、`/forget`；群里不泄露他人私密画像。
- 定时任务：每种 agent 各建一个任务，到点运行并收到报告；暂停、修改、立即运行、删除。
- 做不到的如实标注。

## 10. 待 owner 决定

1. **首版范围（已解决）**：owner 定为 B。
2. **执行方式（已解决）**：按阶段推进，每个阶段结束向 owner 汇报：本地编码提交 → 本机检查全过（类型检查、自动化测试、架构检查、参考仓库无改动）→ 真实飞书端到端验证 → owner 验收。
3. **调试用的飞书应用（已解决）**：使用专用的测试应用，不与本机其他正在运行的飞书机器人共用同一个应用。同一应用有多个长连接时会互相抢事件（依据飞书文档，未实测）。

4. **权限默认值（已解决）**：owner 决定参考 codex-lark-plugin 做权限管理，见 8.9。

## 11. 实测结果和剩余待测项

**已实测**（2026-12-04，本机）
- 续会话失败的表现：三者都是退出码 1。claude 的 stderr 是 `No conversation found with session ID`；codex 是 `no rollout found for thread id`；agy 是 `conversation "…" not found`，同时 stdout 有一条 `status: ERROR` 的 result 事件。用于 `classifyFailure`。
- 并发：同时跑 3 个 claude、3 个 codex、4 个 agy 进程，互不影响。
- 沙箱、配置隔离、图片输入、换模型：见 6.1。
- claude 续会话时 `--settings`、`--allowedTools`、`--add-dir` 等参数不会从上一轮继承，每轮都要重新传 [官方文档]。
- claude 的会话 id 不绑定工作目录 [官方文档]；同一会话不能有两个进程同时续，主体的会话队列已保证这一点。

**剩余待测**（不影响整体设计）
- claude：三档权限各自最终的参数组合；沙箱下的网络访问策略。
- codex：`-m` 换成另一个模型。
- agy：有没有办法禁止 agent 绕过沙箱；只读档的拒绝规则写法。
- 三者：认证失效、限流时的错误文本。

## 12. 留给实现者决定

- 测试框架（`node:test` 加 tsx，或沿用参考项目的 smoke 脚本形式）。
- Node 最低版本（首版不用 `node:sqlite`，不必跟参考项目的 24.15）。
- 移植文件的具体拆分和命名。
- 卡片页脚的用量显示格式。
- 交接总结指令的具体措辞和摘要长度上限。
