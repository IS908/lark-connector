# lark-connector

把飞书 / Lark 会话接到本机的 agent 命令行工具上。同一个运行实例里，不同会话可以用不同的 agent：
Claude Code（`claude`）、Codex（`codex`）、Antigravity（`agy`）。新增一种 agent 只需要加一个适配文件。

> 当前状态：核心对话已实现并通过自动化测试。记忆和定时任务在后续计划中。
> 设计见 [`docs/design/2026-12-04-multi-agent-design.md`](docs/design/2026-12-04-multi-agent-design.md)。

## 前提

- Node 22 或更高。
- 要用的 agent 命令行工具已安装并登录：`claude`、`codex`、`agy` 至少一个。
- 一个飞书自建应用，已开启机器人能力和长连接事件订阅。

## 安装和启动

```bash
npm install
mkdir -p ~/.lark-connector && cp .env.example ~/.lark-connector/.env   # 然后填 LARK_APP_ID、LARK_APP_SECRET
npm run doctor      # 检查环境，逐项报告
npm start           # 前台启动；常驻可用：tmux new-session -d -s lark-connector 'bash scripts/start.sh'
```

- 数据目录默认是 `~/.lark-connector`，用环境变量 `LARK_CONNECTOR_HOME` 可以换。
- `npm start -- --dry-run` 只检查配置和装配，不连接飞书。
- 全部配置项及默认值见 `.env.example`（由 `src/config-schema.ts` 生成，运行 `npm run gen:env` 更新）。

**首次启动前建议先配允许名单。** 名单为空时，任何能找到机器人的人都可以对话，而 agent 以你的身份在本机运行。
在配置里设 `LARK_OWNER_OPEN_ID`，启动后在飞书里发 `/access add user <你的 open_id>`。

## 会话内指令

| 指令 | 作用 |
|---|---|
| `/agent` | 查看当前 agent 和全部 agent 的状态 |
| `/agent <id>` | 切换 agent，先由当前 agent 总结交接 |
| `/agent <id> --fresh` | 切换 agent，不继承上下文 |
| `/model` | 查看当前模型和别名 |
| `/model <名字>` | 设定当前 agent 的模型，例如 agy 下 `/model neon` |
| `/model reset` | 恢复默认模型 |
| `/new` | 当前 agent 开新会话 |
| `/stop` | 终止正在运行的这一轮 |
| `/access` | 查看或修改名单，仅 owner |
| `/help` | 指令说明 |

## 选哪个 agent

优先级：会话里用 `/agent` 设定的 > `chat-defaults.json` 里给这个群配的 > `LARK_DEFAULT_AGENT`（默认 `codex`）。

`<数据目录>/chat-defaults.json` 示例：

```json
{ "version": 1, "chats": { "oc_xxx": { "agent": "claude", "model": "sonnet", "cwd": "/abs/path/to/project" } } }
```

## 权限档位

全局用 `LARK_AGENT_SANDBOX` 设定，也可以按 agent 用 `LARK_AGENT_<ID>_SANDBOX` 覆盖。

| 档位 | 含义 |
|---|---|
| `read-only` | 只能读，不能改文件、不能跑命令，也不能往聊天里发文件 |
| `workspace-write`（默认） | 可以跑命令，写入限于工作目录 |
| `full-access` | 不受限制 |

三种 agent 的约束强度不同：codex 和 claude 在 `workspace-write` 下有系统级沙箱；
**agy 的沙箱可以被 agent 自己绕过，不是硬约束**。`npm run doctor` 和启动日志会标出来。

## 开发

```bash
npm test                 # 类型检查 + 自动化测试 + 架构检查
npm run smoke -- codex   # 对真实 CLI 跑两轮（首轮 + 续会话），可换成 claude / agy
```

新增一种 agent：在 `src/infra/agents/` 加一个实现 `AgentAdapter` 的文件，在 `registry.ts` 的 `builtin()` 和 `ids.ts` 里登记，
录一份该 CLI 的事件流样本并加适配测试。`src/app`、`src/domain`、`src/infra/lark` 不需要改，架构检查会拦住这三处出现具体 agent 名字。
