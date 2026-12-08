# lark-connector

把飞书 / Lark 会话接到本机的 agent 命令行工具上。同一个运行实例里，不同会话可以用不同的 agent：
Claude Code（`claude`）、Codex（`codex`）、Antigravity（`agy`）。新增一种 agent 只需要加一个适配文件。

> 当前状态：核心对话、记忆、定时任务已实现并通过自动化测试。哪些在真实飞书里验证过、哪些还没有，见 [`docs/verification.md`](docs/verification.md)。

文档：[各 agent 的安装和限制](docs/agents.md) · [配置说明](docs/configuration.md) · [架构说明](docs/architecture.md) ·
[验证记录](docs/verification.md) · [设计文档](docs/design/2026-12-04-multi-agent-design.md)

## 前提

- Node 22 或更高。
- 要用的 agent 命令行工具已安装并登录：`claude`、`codex`、`agy` 至少一个。各自的检查方法见 [`docs/agents.md`](docs/agents.md)。
- 一个飞书自建应用（见下面第 1 步）。

## 从零安装

**1. 准备飞书应用。** 在[飞书开放平台](https://open.feishu.cn/app)建一个自建应用，开启机器人能力，然后：

- 申请权限：`im:message.p2p_msg:readonly`（收单聊）、`im:message.group_at_msg:readonly`（收群里 @ 机器人的消息）、
  `im:message:send_as_bot`（发消息）、`im:resource`（下载附件）、`im:message.reactions:write_only`（加表情）、
  `im:message.reactions:read`（收表情事件）、`im:chat:readonly`（解析群成员，用于 @ 人）。
- 事件订阅选「长连接」，订阅 `im.message.receive_v1` 和 `im.message.reaction.created_v1`。
- 发布应用版本。

这份清单沿用自参考项目 codex-lark-plugin 的文档；本项目的验证用的是一个已按此配置好的测试应用，没有从空应用逐项验证过每条权限是否必需。

**2. 安装并配置。**

```bash
git clone <本仓库> && cd lark-connector
bash install.sh
```

`install.sh` 会装依赖（只装在项目目录里），然后逐项问你并写好配置：

- 数据目录（默认 `~/.lark-agent`）
- 飞书应用的 App ID 和 App Secret（Secret 输入时不显示，也不会打印出来）
- owner 的 open_id（可以先留空，见下）
- 启用哪些 agent：本机没装的自动关闭，装了的逐个问；多于一个时再问默认用哪个
- 权限档位
- 是否把你自己加入允许名单（填了 owner、并且还没有名单文件时才问）
- 是否把 `lark-agent` 命令所在的目录加入 PATH（往 shell 的启动文件末尾加一行；已经在 PATH 里就不问）

配置写好后，它把运行所需的程序和依赖拷一份到 `<数据目录>/app/`，并在 `<数据目录>/bin/` 里放一个 `lark-agent` 命令。
之后启动、停止都用这个命令，在任何目录都能运行，不再需要源码目录：源码目录切分支、改代码都不影响已经装好的这一份。
**升级**就是在源码目录拉取新代码后再运行一次 `bash install.sh`，然后 `lark-agent restart`。

它先问完再写：新配置先在临时文件里备好，最后一步才替换，中途 Ctrl-C 或出错都保持原样。已有配置时在原文件上改、改前备份，没问到的配置项原样保留，所以可以反复运行。
最后自动跑一次检查（和 `lark-agent doctor` 是同一个）。**connector 正在运行时改了配置，要重启才生效。**

不知道自己的 open_id 时先留空：启动后给机器人发 `/access`，它会回复你的 open_id；再运行一次 `bash install.sh` 填上并加入允许名单，然后重启 connector。
在这之前名单是空的，任何能找到机器人的人都可以对话，所以这一步尽快做完。

不想交互时用 `--yes`，值从环境变量取（没给的沿用已有配置）。Secret 不要直接写在命令行里，那样会留在 shell 历史里：

```bash
read -rs LARK_APP_SECRET && export LARK_APP_SECRET     # 输入不显示
LARK_APP_ID=cli_xxx LARK_OWNER_OPEN_ID=ou_xxx bash install.sh --yes
unset LARK_APP_SECRET
```

其他参数见 `bash install.sh --help`。

也可以手动配置：`npm install`，建好数据目录（权限 700），把 `.env.example` 复制成 `<数据目录>/.env`（权限 600），
至少填 `LARK_APP_ID`、`LARK_APP_SECRET`、`LARK_OWNER_OPEN_ID`。全部配置项见 [`docs/configuration.md`](docs/configuration.md)。

**3. 检查。**

```bash
lark-agent doctor         # 逐项报告：Node、凭据、每个 agent 是否可用及其约束强度、名单、定时任务
npm run smoke -- codex    # 可选，在源码目录里运行：对真实 CLI 跑两轮，确认这个 agent 能执行并续上会话。可换成 claude、agy
```

**4. 启动和停止。**

```bash
lark-agent start          # 在后台启动，连上飞书后提示「已启动」
lark-agent status         # 是否在运行
lark-agent logs           # 最近的输出；加 -f 持续跟随
lark-agent restart        # 改了配置、升级之后
lark-agent stop           # 停止；等不到它退出时可以加 --force
```

- 刚装完的那个终端里 PATH 还没更新，先用完整路径 `~/.lark-agent/bin/lark-agent`，或者新开一个终端。
- 用 `--home` 装到别的数据目录时，命令在那个目录的 `bin/` 里，管的就是那个目录的实例。
- 它启动的进程不挂在终端上，关掉终端不会停；机器重启后不会自动启动。
- 输出写在 `<数据目录>/logs/connector.out`，超过 10 MB 时在下次启动时轮换一份。
- 之前用 `npm start` 启动的实例，`lark-agent status` 和 `lark-agent stop` 同样认得。
- 配置只认数据目录里的 `.env`：运行 `lark-agent start` 的那个 shell 里如果设了 `LARK_` 开头的变量（除了 `LARK_CONNECTOR_HOME`），不会传给 connector，并且会提示是哪几个。其余环境变量照常继承。
- 它只管自己所在的那个数据目录。判断「是不是在运行」看的是数据目录里的锁：进程要活着、是 connector、启动时间和锁里记的一致，三样都对才算，所以不会误停别的进程。
- 升级时如果 connector 正在运行，旧的那份程序会留到下次 `lark-agent start`（或 `restart`）时再删，运行中的实例不受影响。
- 一台机器上装了多个数据目录时，只有第一个的 `lark-agent` 会加进 PATH，其余的用完整路径运行。
- 想在前台运行（调试时），在源码目录里 `npm start`，看到 `connected to Feishu; waiting for messages` 即可。安装时加 `--skip-app` 则不装这份副本和命令。

**5. 配允许名单。** 名单为空时，任何能找到机器人的人都可以对话，而 agent 以你的身份在本机运行。
`install.sh` 里选了「把自己加入允许名单」的话这一步已经做完。否则启动后先在飞书里给机器人发 `/access add user <你的 open_id>`，之后只有名单里的人和群能用。

其他：

- 数据目录默认是 `~/.lark-agent`（早先的版本是 `~/.lark-connector`；`install.sh` 发现旧目录还在时会告诉你怎么继续用它或换过来），用环境变量 `LARK_CONNECTOR_HOME` 可以换。一个数据目录、一个飞书应用同一时刻只能有一个实例。
- 在源码目录里 `npm start -- --dry-run` 只检查配置和装配，不连接飞书。
- 日志在 `<数据目录>/logs/`。

## 会话内指令

| 指令 | 作用 |
|---|---|
| `/agent` | 查看当前 agent 和全部 agent 的状态 |
| `/handoff <agent>` | 切换 agent，先由当前 agent 总结交接，新 agent 带着上下文 |
| `/switch <agent>` | 切换 agent，不继承上下文 |
| `/handoff <agent> <内容>`、`/switch <agent> <内容>` | 切换之后，直接把后面的内容交给新 agent，一条消息完成 |
| `/<agent> <内容>` | `/handoff <agent> <内容>` 的简写，例如 `/codex 帮我看下这个报错` |
| `<agent>:<模型>` | 上面几种写法里的 agent 都可以带上模型，例如 `/codex:gpt-6-luna 帮我看下这个报错`、`/switch claude:haiku 重新来` |
| `/model` | 查看当前模型和别名 |
| `/model <名字>` | 设定当前 agent 的模型，例如 agy 下 `/model neon` |
| `/model reset` | 恢复默认模型 |
| `/new` | 归档当前对话并开新会话，摘要会带给新会话 |
| `/compact` | 压缩上下文：写一份摘要，换成从这份摘要开始的新会话，agent 和模型不变（单聊里由当前 agent 写，群聊里由记忆功能从聊天记录写） |
| `/flush` | 把当前对话立即归档进记忆，会话不变 |
| `/memory` | 查看机器人记住的关于你的内容，每行带编号 |
| `/forget <编号>` | 删除一条记忆；加 `--private` 删私密层的，加 `--rule` 同时加入隐私规则 |
| `/stop` | 终止正在运行的这一轮 |
| `/access` | 查看或修改名单，仅 owner |
| `/help` | 指令说明 |

## 一条消息里切换并提问

想让另一个 agent 来回答，不用先切换再发问：

- `/codex 帮我看下这个报错`：切到 codex，由当前 agent 总结交接，然后把「帮我看下这个报错」交给 codex。
- `/switch codex 帮我看下这个报错`：同样切到 codex，但不继承之前的上下文。
- `/codex:gpt-6-luna 帮我看下这个报错`：同时把这个会话里 codex 的模型设成 `gpt-6-luna`，和 `/model` 设定的是同一个位置。

几点行为：

- 切换是持续的：之后这个会话一直用新的 agent 和模型，直到再次切换。
- `/codex` 后面不带内容，就是 `/handoff codex`。agent 的名字不分大小写，冒号用全角的 `：` 也可以。
- 已经是这个 agent（和这个模型）时，`/codex xxx` 不重复交接，直接当普通消息处理，当前有一轮在运行时也照常排队。
- 一个会话的第一条消息就带前缀时（之前什么都没有），不回「已切换到 …」这类提示，直接回答。
- `/switch` 到当前正在用的 agent，是让它从头开始：开一个新会话，不继承之前的上下文，并回一句说明。
- 不继承上下文时，之前的对话也不会作为「最近的对话」带给新 agent。
- 交接需要时间时，先回一句「正在让 X 总结交接」，然后回一句切换结果，再是新 agent 的回答。交接失败时切换仍然完成，回答前会说明新会话没有继承上下文。
- 交接期间发 `/stop` 会取消切换，这条消息也不执行。交接期间发来的其他消息会等切换完成，由新 agent 回答。
- agent 不存在、不可用、模型名不合法，或者当前有一轮正在运行时，整条消息都不执行，并说明原因。
- 切换后面跟的必须是要问的内容，不能是另一条指令（比如 `/switch codex /new`），那样会提示分两条发。
- 消息里带的图片、文件和引用，一并交给新 agent。
- 必须带斜杠。不带斜杠的 `codex xxx` 是普通消息；`/codex/src/x.ts`、`/codex.md` 这样的路径和文件名也是普通消息。
- 新 agent 的第一轮如果失败，写好的交接摘要会留着：再发一条消息，或者再切到别的 agent，都会带上它。

## 长任务的进度

一轮运行超过 30 秒时，机器人会发一条进度消息，第一行写明是哪个 agent 和模型在处理（`agent:模型`，用默认模型且 agent 没有报出模型名时只写 agent），下面列出它正在执行的步骤。这条消息之后原地更新，不会刷屏；结束时改成一行：已完成（或已停止、未完成）、agent 和模型、共几步、用时多久，然后才是答复。

以卡片发出的答复，角标是一行精简的信息，例如 `claude:claude-opus-5-5 · ⏱19s · 📊 20.1k (2%)`：回答的 agent 和模型、用时、这一轮结束时会话的上下文占用。`agent:模型` 和进度消息、`/<agent>:模型名` 的写法一致；模型用的是 agent 自己报出的名字，agent 没报、又没有指定模型时只写 agent。

`📊` 是会话现在有多大（最后一次模型调用的输入加输出），用来判断要不要开新会话；括号里是它占模型上下文窗口的比例，agent 不报窗口大小时没有括号（agy）。它不是用掉的 token：一轮里每调一次工具，整个上下文就重新发给模型一次，用掉的 token 是这些次的总和，步骤越多越大。用掉的 token 按各家 CLI 报出的原样记在日志的 `turn done` 一行（`in=… cached=… out=… ctx=… window=…`）；codex 和 agy 续接会话时报的是整个会话的累计，不是这一轮的。codex 的输出里没有上下文占用，是从它自己的会话文件（`~/.codex/sessions/`）里读的，读不到就不显示这一项。短回复是纯文本，没有角标，发 `/agent` 查看当前的 agent 和模型。

飞书一条消息最多能编辑 20 次，所以更新会越来越稀：头两次间隔 15 秒，之后每次比上一次长三成。相关设置是 `LARK_PROGRESS_FIRST_DELAY_MS`、`LARK_PROGRESS_MAX_UPDATES`（设 0 关闭）、`LARK_PROGRESS_MIN_INTERVAL_MS`。旧的 `LARK_PROGRESS_MAX_MESSAGES` 已不再使用，写了也不生效。

## 压缩上下文

会话越长，每次调用带的上下文越多，越慢也越贵。答复卡片角标里的 `📊` 是会话现在的上下文占用；觉得大了，发 `/compact`。

- **做什么**：单聊里，当前 agent 在原会话里写一份摘要（用户要什么、做到哪了、仍然有效的决定和约束、涉及的文件、还没做完的事），然后这个会话换成同一个 agent、同一个模型的新会话，下一条消息带上这份摘要。群聊见下面。
- **和 `/new` 的区别**：`/new` 是换话题，摘要由记忆功能从聊天记录里写（记忆没开就什么都不带）；`/compact` 是接着干，摘要由 agent 自己写，它知道自己读过什么文件、跑过什么命令。
- **失败不丢上下文**：没能得到摘要（agent 出错、超时）或者被 `/stop` 取消时，会话保持不变，下一条消息仍然接着原来的会话（单聊里，原会话会多出「请写摘要」这一次问答）。
- **期间**：写摘要最长约 2 分钟（`LARK_HANDOFF_TIMEOUT_MS`），单聊群聊都一样；这时会话算在运行中，可以用 `/stop` 取消；期间到达的消息等压缩完成后在新会话里回答。
- **群聊**：和交接一样，摘要不由 agent 的会话来写（它可能看过某位成员的私密记忆），而是由记忆功能从群里实际说过的话来写，所以比单聊的粗：
  - 只用得上记忆里还没归档的那部分对话（重启后、闲置 3 小时后、`/flush` 后，之前的已经归档），答复里会说摘要是根据最近多少条消息整理的；更早的内容不在摘要里，但仍在记忆中，新会话照常能用到记忆。
  - 只总结这一个会话：同一个群里的话题和任务报告下的追问是各自的会话，不会被算进来，也不受影响。
  - 记忆没开、这个会话还没有记录时不压缩，并说明原因。
  - 群里任务报告下的追问不能压缩：聊天记录里只有追问，没有那次运行本身查到的内容。单聊里可以。
- **会丢什么**：摘要之外的细节。agent 自己的系统提示和工具说明本来就占一两万到三万 token，这部分压不掉，所以很短的会话压缩后数字不会变小。
- 各家 CLI 接近上下文上限时自己也会压缩，`/compact` 是让你提前、主动地做。它不带参数；后面跟了别的内容就当成普通消息交给 agent。

## 选哪个 agent

优先级：会话里用 `/handoff` 或 `/switch` 设定的 > `chat-defaults.json` 里给这个群配的 > `LARK_DEFAULT_AGENT`（默认 `codex`）。

`<数据目录>/chat-defaults.json` 示例：

```json
{ "version": 1, "chats": { "oc_xxx": { "agent": "claude", "model": "sonnet", "cwd": "/abs/path/to/project" } } }
```

## 记忆

记忆属于用户和群，不属于某个 agent：三种 agent 共用同一份，换 agent 不丢。

- **存什么**：对话摘要（按群、按话题）、用户画像（每行一条事实，分公开和私密两层）、技能说明。
- **存在哪**：数据目录下的 `memories/`，都是 Markdown 文件，可以直接看和改。隐私规则在 `privacy-rules.md`。
- **怎么产生**：对话先进内存里的缓冲。闲置 3 小时后自动归档，或攒到 200 条时归档，或用 `/flush`、`/new`、切换 agent 时归档。归档由 `LARK_MEMORY_AGENT` 指定的 agent 写一段摘要（默认是全局默认 agent），只读运行；摘要和画像提炼可以用该 agent 较便宜的模型（`LARK_AGENT_<ID>_SUMMARY_MODEL`，claude 默认用 `haiku`），见 [`docs/agents.md`](docs/agents.md)。agent 也可以在对话中主动记住一件事。
- **怎么使用**：每条消息会带上相关的摘要、发送者的画像和技能。单聊带公开和私密两层；群里只带公开层和发送者自己的私密层，通道不会把别人的私密内容带进 prompt。群里换了说话的人，agent 会话会重开，不会续上见过别人私密内容的那个会话。
- **群里用 `/handoff` 切换 agent**：交接摘要只根据群里实际说过的话整理，不让旧 agent 自己总结，避免把它见过的私密内容写进全群共享的记忆。
- **隐私**：疑似凭据的内容拒绝入库。命中隐私规则的内容自动归入私密层。
- **关闭**：`LARK_MEMORY_ENABLED=false`。
- **重启**：还没归档的缓冲在内存里，重启会丢；已归档的内容不受影响。

已知限制：
- 检索主要看新近程度，关键词按空白切分，对不带空格的中文句子基本不起作用。
- **记忆文件就在本机磁盘上**。claude 被禁止读取它们；codex 和 agy 读得到（包括别人的私密画像），见「权限档位」一节的对照表。

## 定时任务

在对话里直接说，例如「每个工作日早上 9 点总结一下这个仓库昨天的提交」。agent 会请 connector 建一个任务，connector 在会话里回一条确认，写明任务 id、时间和下一次运行。

- **两种任务**：到点运行 agent 并把它的回答发出来；或者到点发一段固定文字。
- **时间写法**：`daily at 09:00`、`weekdays at 09:00`、`weekly on mon at 09:00`、`every 5m`、`every 2h`，或 5 段 cron 表达式。不支持只跑一次的任务。时区默认取 `LARK_CRON_TIMEZONE`。
- **结果发到哪**：任务在哪个会话里创建，结果就发到哪个会话（话题里创建的，发到所在的群）。不能指定别的会话。
- **用哪个 agent**：创建时可以点名，例如「用 claude 每天早上 9 点……」；不点名就用创建时所在会话当时的 agent 和模型。之后会话再切换 agent 不影响已有任务。
- **每次运行都是全新的**：不接着聊天的上下文，不带记忆，也不能往聊天里发文件。任务内容要写得能独立看懂。
- **在报告下面追问**：回复某一次的报告（包括回复后面的答复），接话的是写这份报告的 agent，接着那一次运行的会话继续，所以它记得自己查过什么。
  - 每一次运行各有各的对话，互不相干；下一次运行也不会知道你追问过什么（追问时 agent 写进任务目录的文件除外，那个目录是各次运行共用的）。
  - 不回复报告、直接发的消息，仍然是这个会话原来的 agent 和上下文。
  - 追问时 agent 在任务自己的目录里工作，读得到所属会话的文件；`/agent`、`/handoff`、`/switch`、`/model`、`/new`、`/compact`、`/stop` 在报告下面发，管的是这段追问。
  - 群里第一个追问的人接上运行时的会话；之后换了别人追问，会话会重开，只剩被引用的报告文字（原因见「记忆」一节的群聊隐私）。群里追问和平时一样要 @ 机器人。
  - **群里谁都可以追问，不限于任务的创建者。** 接上的是运行时的会话，所以追问的人可以让 agent 说出任务内容，也可以让它读写任务目录。别人用「查看任务」看不到任务内容这条规则，在追问这里不成立。
  - 在报告或它下面的答复上点表情，也算这段追问。
  - 任务删除后，它所有报告下的追问都结束，之后的回复按普通回复处理。
  - 重启后补发的报告、只发出一部分的报告，下面没有追问。
  - 报告发出 30 天内没人再追问，这段对话就不再保留，之后的回复按普通回复处理。固定文字的任务没有 agent，回复它也按普通回复处理。
- **同一个任务的各次运行共用一个目录**（`<工作目录根>/_jobs/<任务 id>/`）：上一次留下的文件下一次看得到，要跨次传递信息只能靠这里的文件。新建任务时这个目录是空的，删除任务时目录一并删除。
- **管理**：同样在对话里说——列出任务、查看某个任务、暂停、恢复、修改、删除、立即运行一次。只有创建者能改、删、运行自己的任务；群里的其他人能看到发到这个群的任务，但看不到任务内容。
- **owner 可以管所有任务**：`LARK_OWNER_OPEN_ID` 指定的人在和机器人的单聊里说「列出定时任务」会看到实例上的全部任务（含创建者和目标会话），并且可以暂停、删除、运行任何一个。
- **创建者被移出允许名单后**，他的任务到点不再运行，自动暂停。
- **规则文件同样生效**：任务运行时和聊天会话一样，开头带上 `LARK_AGENT_RULES_FILE` 的内容。
- **报告的角标**：一行，例如 `agy:gemini-4-neon-high · 日报 · daily-report · 📊 28.3k`：运行这一次的 `agent:模型`、任务名称、任务 id、这一次运行结束时的上下文占用（在报告下面追问会接着这个会话；含义同普通答复的角标，用掉的 token 在日志的 `run done` 一行）。运行中断后补发的「结果未知」报告没有这个数，agent 和模型按任务的设置写。固定文字的任务没有 agent，是纯文本，没有角标。
- **失败**：这次运行失败会发一条错误报告，任务保持启用。目标会话不可用（机器人被移出群）时任务自动暂停。
- **重启和停机**：停机期间错过的时间点，恢复后只补最近的一次，而且只在迟到不超过 6 小时（`LARK_CRON_MAX_LATENESS_HOURS`）时补。运行到一半时进程停止或中断的那一次不重跑，下次启动时发一条「结果未知」的报告。还在排队、没开始跑的任务，下次启动后照常运行。报告发送到一半中断的，50 分钟内重启会补发（飞书按报告的编号去重，不会重复），更久的不补。
- **只读档**的 agent 不能创建和管理任务。
- **关闭**：`LARK_CRON_ENABLED=false`。任务文件在 `<数据目录>/jobs/`，每个任务一个 JSON。

## 权限档位

全局用 `LARK_AGENT_SANDBOX` 设定，也可以按 agent 用 `LARK_AGENT_<ID>_SANDBOX` 覆盖。

| 档位 | 含义 |
|---|---|
| `read-only` | 只能读，不能改文件、不能跑命令，也不能往聊天里发文件 |
| `workspace-write`（默认） | 可以跑命令，写入限于工作目录 |
| `full-access` | 不受限制 |

三种 agent 的约束强度不同，`lark-agent doctor`、启动日志和 `/agent` 都会标出来：

| | codex | claude | agy |
|---|---|---|---|
| `workspace-write` 下写入限于工作目录 | 系统级沙箱 | 系统级沙箱 | 有沙箱，但 agent 可以自己绕过 |
| 不加载你的全局配置 | 是 | 是 | 否，继承你的配置 |
| 读不到 connector 自己的文件（`.env`、名单、会话记录、日志、记忆、任务文件） | **读得到** | 读不到（例外见下） | **读得到** |
| 读不到别的会话的文件（附件、工作目录、临时目录） | **读得到** | 读不到（例外见下） | **读得到** |

最后两行的含义：agent 以你的身份在本机运行。codex 和 agy 没有「禁止读某些文件」的手段，所以用这两种 agent 时，
能和机器人对话的人可以让 agent 去读 `.env` 里的 App Secret 或别人的私密记忆。connector 不会主动把这些内容带进 prompt，
也不允许 agent 把这些文件发到聊天里，但挡不住它读了以后用文字说出来。**只把机器人开放给你信任的人**；
需要更严的隔离时，只启用 claude（`LARK_AGENT_CODEX_ENABLED=false`、`LARK_AGENT_AGY_ENABLED=false`）。claude 的两个例外：
`full-access` 档没有沙箱，读保护不成立；`LARK_AGENT_CLAUDE_INHERIT_USER_CONFIG=true` 时会加载你自己的 claude 设置，里面的放行规则可能放宽读取范围，connector 看不到，所以也按「读得到」报告。

每个会话的文件是分开放的：附件在 `inbox/<会话>/`，工作目录在 `workdir/<会话>/`。用 claude 时，一个会话的 agent 只读得到自己会话的这些目录，
读不到别的会话的附件和工作目录，也读不到 claude 自己保存的其他会话的对话记录、输入历史和临时文件。几点说明：

- 「把文件发到聊天里」这个动作对三种 agent 都会拒绝别的会话的文件和 connector 自己的文件；这些目录之外的本机文件照常可以发。但 codex 和 agy 可以直接读到别的会话的文件再用文字说出来。
- 定时任务每次运行在自己的目录里，另外读得到它所属会话的工作目录。
- 如果你把某个会话的工作目录设成了工作目录根本身，或者包含它的目录，这个会话就读得到所有会话的工作目录。
- `LARK_AGENT_CWD` 要指向一个只给 connector 用的目录。如果它包含你的主目录或数据目录，范围太大没法整体禁止读取，各会话的工作目录就不再互相隔离，`lark-agent doctor` 会提示。
- 升级前已经收到的附件留在 `inbox/` 根下，不再交给任何会话（claude 读不到，codex 和 agy 仍然读得到），按 `LARK_INBOX_MAX_AGE_HOURS` 到期清理；设为 0 就不会清理，需要手动删。

## 常见问题

**发了消息没有任何反应。** 依次看：实例是否在运行并且日志里有 `connected to Feishu`；发消息的人或群是否在允许名单里（不在名单里的消息会被直接丢弃，不回复）；
群里是否 @ 了机器人；同一个飞书应用是否被另一个程序连着（长连接只会把事件给其中一个）。

**回复说某个 agent 不可用。** 运行 `lark-agent doctor` 看原因，通常是命令不在 `PATH` 里或没有登录。`lark-agent start` 用的是你运行它的那个 shell 的 `PATH`，启动时发现哪个 agent 的命令找不到，会直接提示。命令不在 `PATH` 时用 `LARK_AGENT_<ID>_COMMAND` 写绝对路径。
用 tmux 或开机自启时，`PATH` 往往和你的终端不同。

**回复说需要重新登录或额度用完。** 在终端里直接运行对应的 CLI 处理，connector 不保存任何 agent 的登录信息。

**`/access` 提示没有权限。** 只有 `LARK_OWNER_OPEN_ID` 指定的人能用。open_id 是按应用区分的，要用你在这个应用下的 open_id。

**想换 agent 或模型。** `/agent` 看状态；`/handoff <agent>` 带着上下文换，`/switch <agent>` 不带上下文换；`/model <名字>` 换模型。按群固定用哪个，写在 `chat-defaults.json` 里。

**定时任务没有按时运行。** `lark-agent doctor` 会报告任务数量和调度是否开启；任务指定的 agent 不可用时也会标出。停机超过 6 小时错过的那次不会补。

**想清掉某个会话的上下文。** `/new`。只是嫌上下文太长、还想接着做：`/compact`。想让机器人忘掉关于你的某条记忆：`/memory` 看编号，`/forget <编号>`。

## 开发

```bash
npm test                 # 类型检查 + 自动化测试 + 架构检查
npm run smoke -- codex   # 对真实 CLI 跑两轮（首轮 + 续会话），可换成 claude / agy
npm run gen:docs         # 改了配置项之后，重新生成 .env.example 和 docs/configuration.md
```

新增一种 agent：在 `src/infra/agents/` 加一个实现 `AgentAdapter` 的文件，在 `registry.ts` 的 `builtin()` 和 `ids.ts` 里登记，
录一份该 CLI 的事件流样本并加适配测试。`src/app`、`src/domain`、`src/infra/lark` 不需要改，架构检查会拦住这些目录里出现具体 agent 名字。
完整步骤见 [`docs/architecture.md`](docs/architecture.md)。
