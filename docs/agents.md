# 各 agent 的安装和配置

connector 只调用本机已安装的命令行工具，不负责安装它们。下面的结论都来自本机实测或 `--help`，版本见各节。

先确认三件事对每个要用的 agent 都成立：命令在 `PATH` 里；已经登录；`npm run smoke -- <id>` 通过。

```bash
npm run doctor          # 逐项检查，列出每个 agent 是否可用、档位、约束强度
npm run smoke -- codex  # 对真实 CLI 跑两轮：首轮 + 续会话。可换成 claude、agy
```

## 对照

| | codex | claude | agy |
|---|---|---|---|
| 实测版本 | 0.170.0 | 2.1.330 | 1.5.24 |
| 命令 | `codex` | `claude` | `agy` |
| 非交互运行 | `exec --json` | `-p --output-format stream-json --verbose` | `-p --output-format stream-json` |
| prompt 传入方式 | 标准输入 | 标准输入 | 命令行参数（上限 256 KB） |
| 续会话 | `exec resume <id>` | `--resume <id>` | `--conversation <id>` |
| 选模型 | `-m` | `--model` | `--model`；`agy models` 可列出 |
| 看图 | `--image` 参数 | 路径写进 prompt，用读文件工具 | 同 claude |
| 不加载你的全局配置 | `--ignore-user-config` | `--setting-sources project,local --strict-mcp-config` | 没有开关，继承 |
| `read-only` 档 | `--sandbox read-only` | 禁用 shell 和写文件工具 | 计划模式加拒绝 shell 的规则 |
| `workspace-write` 档 | `--sandbox workspace-write`，系统级 | 开启沙箱设置，系统级 | `--sandbox`，agent 可自行绕过 |
| `full-access` 档 | `--sandbox danger-full-access` | 跳过权限检查 | 跳过权限检查 |
| 禁止读 connector 自己的文件 | 做不到 | 可以（`read-only` 和 `workspace-write` 档；`full-access` 档做不到） | 做不到 |

每个 agent 都可以用环境变量单独配置（`<ID>` 为大写的 agent id）：

```bash
LARK_AGENT_<ID>_ENABLED=true|false
LARK_AGENT_<ID>_COMMAND=/path/to/cli        # 命令不在 PATH 里时
LARK_AGENT_<ID>_MODEL=<默认模型>
LARK_AGENT_<ID>_MODEL_ALIASES={"别名":"模型id"}
LARK_AGENT_<ID>_SANDBOX=read-only|workspace-write|full-access
LARK_AGENT_<ID>_INHERIT_USER_CONFIG=true|false
LARK_AGENT_<ID>_MAX_CONCURRENT=<数字>
```

## codex

- 登录：`codex login`。隔离模式下登录态正常（实测）。
- 默认模型由 codex 自己的配置决定；用 `LARK_AGENT_CODEX_MODEL` 或会话里 `/model <名字>` 指定。
- 限制：没有禁止读取指定路径的手段，读得到 connector 的 `.env` 和记忆文件。

## claude

- 登录：在终端运行一次 `claude` 完成登录。隔离模式下登录态正常（实测）。
- 隔离模式不加载你的全局 `CLAUDE.md`、hooks、插件和 MCP。connector 会把 `LARK_AGENT_RULES_FILE` 指向的文件（默认 `~/.claude/CLAUDE.md`）在每个新会话开头注入，对三种 agent 一视同仁。
- 续会话时参数不会从上一轮继承，connector 每轮都完整传入。
- 不使用 `--bare`：它不读取登录凭据，也不加载 `CLAUDE.md`。

## agy

- 登录：在终端运行一次 `agy` 完成登录。
- `neon` 是内置别名，对应 `gemini-4-neon-high`。其他档位直接写模型 id，例如 `/model gemini-4-neon-low`；`/model` 不带参数会列出可选模型。
- 限制：
  - `--sandbox` 会拦住工作目录外的写入，但 agent 可以带上绕过参数重试并成功。写入范围不是硬约束。
  - 没有不加载全局配置的开关，你的 agy 全局设置会生效。
  - 读得到 connector 的 `.env` 和记忆文件。
  - 只读档下它倾向于先写一份计划再回答。

## 该启用哪些

- 只有你自己用：三种都可以开。
- 开放给其他人：只启用 claude（`LARK_AGENT_CODEX_ENABLED=false`、`LARK_AGENT_AGY_ENABLED=false`），并配好允许名单。原因见上表最后一行。
