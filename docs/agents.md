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
| 写记忆摘要用的模型（不配置时） | 默认模型 | `haiku` | 默认模型 |

每个 agent 都可以用环境变量单独配置（`<ID>` 为大写的 agent id）：

```bash
LARK_AGENT_<ID>_ENABLED=true|false
LARK_AGENT_<ID>_COMMAND=/path/to/cli        # 命令不在 PATH 里时
LARK_AGENT_<ID>_MODEL=<默认模型>
LARK_AGENT_<ID>_SUMMARY_MODEL=<写记忆摘要用的模型>
LARK_AGENT_<ID>_MODEL_ALIASES={"别名":"模型id"}
LARK_AGENT_<ID>_SANDBOX=read-only|workspace-write|full-access
LARK_AGENT_<ID>_INHERIT_USER_CONFIG=true|false
LARK_AGENT_<ID>_MAX_CONCURRENT=<数字>
```

## 写记忆摘要用的模型

记忆摘要和画像提炼在后台跑、次数多、输入只是一段对话文本，不需要对话用的那个模型。`LARK_AGENT_<ID>_SUMMARY_MODEL` 指定负责归档的那个 agent（`LARK_MEMORY_AGENT`，默认是全局默认 agent）做这两件事时用哪个模型，可以写别名。

- claude 不配置时用 `haiku`：这是 CLI 自带的别名，一直指向当前的小模型。想让摘要也用对话的模型，把这一项写成那个模型的名字（留空不行，留空仍是 `haiku`）。
- codex 和 agy 没有这样稳定的名字，便宜模型的 id 随版本和账号变化，所以不配置时仍用默认模型。可用的名字：codex 看它自己的模型列表，agy 运行 `agy models`。
- 便宜模型那一次运行失败时（比如名字已经失效），会用默认模型再跑一次，并在日志里记一行，记忆不会因此停掉。
- 只影响记忆摘要和画像提炼：闲置或攒满后的自动归档、`/flush`、`/new`（`/new` 带给新会话的那段摘要就是这份归档摘要）、切换 agent 时不交接只归档的情况。
- 对话、定时任务、切换 agent 时的交接总结都不受影响；群里切换 agent 时交给新 agent 的那份摘要也仍用默认模型。
- 账号没登录或被限流造成的失败不会换模型重跑，换了也一样。
- `npm run doctor` 会在「记忆」一行写出摘要实际用的模型。

实测（2026-12-06，本机）：三种 agent 用各自的便宜模型跑真实的摘要和画像提炼提示，结果见 [`verification.md`](verification.md) 的「进度消息和摘要模型」一节。

## codex

- 登录：`codex login`。隔离模式下登录态正常（实测）。
- 默认模型由 codex 自己的配置决定；用 `LARK_AGENT_CODEX_MODEL` 或会话里 `/model <名字>` 指定。
- 限制：没有禁止读取指定路径的手段，读得到 connector 的 `.env` 和记忆文件，也读得到别的会话的附件和工作目录。

## claude

- 登录：在终端运行一次 `claude` 完成登录。隔离模式下登录态正常（实测）。
- 隔离模式不加载你的全局 `CLAUDE.md`、hooks、插件和 MCP。connector 会把 `LARK_AGENT_RULES_FILE` 指向的文件（默认 `~/.claude/CLAUDE.md`）在每个新会话开头注入，对三种 agent 一视同仁。
- 续会话时参数不会从上一轮继承，connector 每轮都完整传入。
- 不使用 `--bare`：它不读取登录凭据，也不加载 `CLAUDE.md`。
- 读保护（实测，2.1.330）：
  - shell 命令由系统沙箱管：connector 自己的文件、所有会话共用的 `inbox/`、`turns/`、工作目录根整体禁止读取，再单独放行本会话自己的子目录（`sandbox.filesystem.denyRead` 加 `allowRead`）。通过辅助脚本间接读取同样被拦住。
  - 读文件、搜索这类内置工具不受沙箱的读规则约束，靠的是工作目录范围：非交互模式下，工作目录和显式加入的目录之外一律拒绝。connector 只把本会话自己的目录加进去。
  - connector 自己的文件另外写了拒绝规则，这类规则在任何档位都生效。共用目录里有本会话要放行的子目录时不能写这种规则，因为它没法对子目录单独放行。
  - claude 自己也在磁盘上留着所有会话的内容：配置目录（默认 `~/.claude`）里有对话记录、输入历史、文件备份和会话状态，`~/.claude.json` 是它的全局文件，
    共用临时目录（`/tmp/claude-<uid>/`）里每个会话一个子目录，放后台命令的输出等。这些对 shell 命令都禁止读取，只放行 shell 启动要用的 `shell-snapshots`。
    本次运行自己的临时文件通过 `CLAUDE_CODE_TMPDIR` 改放到本轮的临时目录里。实测 shell 命令、here-document、临时文件、后台命令、续会话都正常。
  - 「别的会话的临时目录」是按名字模式禁止的，只有 macOS 的沙箱支持模式，所以这一条只在 macOS 上加。共用临时目录的顶层仍是各会话 shell 共用的。
  - 一轮对话改不了工作目录里 claude 的项目设置文件（`.claude` 目录下的 `settings.json` 和 `settings.local.json`）。实测：写文件工具被拒绝，shell 和辅助脚本被沙箱拦住。所以不能靠改设置给下一轮放宽权限。
  - 两种情况按「读得到」报告：`full-access` 档没有沙箱；继承用户配置时，你自己的设置里的放行规则可能放宽读取范围。

## agy

- 登录：在终端运行一次 `agy` 完成登录。
- `neon` 是内置别名，对应 `gemini-4-neon-high`。其他档位直接写模型 id，例如 `/model gemini-4-neon-low`；`/model` 不带参数会列出可选模型。
- 限制：
  - `--sandbox` 会拦住工作目录外的写入，但 agent 可以带上绕过参数重试并成功。写入范围不是硬约束。
  - 没有不加载全局配置的开关，你的 agy 全局设置会生效。
  - 读得到 connector 的 `.env` 和记忆文件，也读得到别的会话的附件和工作目录。
  - 只读档下它倾向于先写一份计划再回答。
  - 附加目录（`--add-dir`）有两个副作用（实测，1.5.25）：
    - 它会记住一个会话里给过它的每个目录。其中任何一个不存在了，续会话时所有 shell 命令都会失败，报 `Command failed to run: <目录>: no such directory`。
    - 只要给了附加目录，它的 shell 命令就在其中一个附加目录里执行，而不是在会话的工作目录里。
  - connector 的处理：`full-access` 档不给它任何附加目录（这个档位它本来就读写得到那些位置），命令在工作目录里执行；`workspace-write` 档给它一个每轮位置都相同的会话目录，命令会在那个目录里执行，用相对路径写的文件也落在那里，不在工作目录。
  - 在 2026-12-07 之前开始的 agy 会话已经记住了被删掉的目录，需要发一次 `/new`。

## 该启用哪些

- 只有你自己用：三种都可以开。
- 开放给其他人：只启用 claude（`LARK_AGENT_CODEX_ENABLED=false`、`LARK_AGENT_AGY_ENABLED=false`），并配好允许名单。原因见上表最后一行。
