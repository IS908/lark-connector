# 架构说明

lark-connector 是一个独立常驻进程：收飞书消息，按会话选一个 agent 命令行工具执行，把结果发回飞书。
它自己是宿主，不作为任何 agent 的插件运行。

## 分层

```text
入口 (src/index.ts, src/bootstrap/)        装配和进程生命周期
    ↓
应用 (src/app/)                            用例：跑一轮、指令、切换 agent、记忆、定时任务
    ↓
领域 (src/domain/)                         纯模型：会话记录、指令解析、沙箱档位
    ↓
端口 (src/ports/)  ←  基础设施 (src/infra/)   适配、飞书收发、存储、回传动作、记忆、任务
```

内层不依赖外层。`npm run check:architecture`（`npm test` 的一部分）机械地检查：

- `src/domain`、`src/ports` 不引用 `src/infra`、`src/app`。
- `src/app` 只能从 `src/infra/agents` 引用注册表和子进程执行，不能引用任何具体适配。
- `src/app`、`src/domain`、`src/ports`、`src/infra/lark`、`src/infra/memory`、`src/infra/jobs` 里不出现具体 agent 的名字。
- `src/` 内没有运行时循环依赖。

## 目录

| 目录 | 内容 |
|---|---|
| `src/ports/agent.ts` | 适配接口和统一事件 |
| `src/infra/agents/` | 三个适配、注册表、通用子进程执行 |
| `src/infra/lark/` | 飞书收发、卡片、回复、附件下载、名单。从 codex-lark-plugin v2.22.0 移植，每个文件首行注明来源 |
| `src/infra/store/` | 会话记录和按群默认值的文件存储 |
| `src/infra/actions/` | agent 回传动作的文件通道和各个动作的处理 |
| `src/infra/memory/` | 记忆的存储、检索、隐私规则（移植） |
| `src/infra/jobs/` | 定时任务的定义、计划解析、存储和管理（移植） |
| `src/app/` | 用例层 |
| `src/bootstrap/app.ts` | 把所有部件接起来；不建立飞书连接，便于测试 |
| `scripts/` | `doctor`、架构检查、真实 CLI 冒烟测试、文档生成 |

## 一条消息的路径

1. 飞书长连接收到事件，`LarkChannel` 做名单检查和群里是否 @ 的判断。不通过的直接丢弃。
2. 通过的消息先交给「排队前」钩子：如果是会话内指令（`/agent`、`/stop` 等），立即处理并回复，不进队列。
3. 其余消息加确认表情、下载附件、取引用内容，进入该会话的顺序队列。没有 @ 机器人的群消息（群在免 @ 名单里）这时不加表情：它很可能不需要回复，加了又撤反而打扰；等 agent 发起第一次工具调用时才补上。
4. 队列里：记入记忆缓冲 → 检索记忆 → 交给入站用例。
5. 入站用例为这一轮建回传通道，调用 `AgentTurnRunner.runChatTurn`。
6. `AgentTurnRunner` 在该会话自己的执行队列里：读会话记录，决定用哪个 agent、哪个目录、哪个模型，能否续上已有的 agent 会话；拼 prompt；取并发名额；通过适配拼出命令行并启动子进程；把事件流翻译成统一事件。
7. 结束后写回会话记录，回复用户，执行 agent 请求的回传动作，清理本轮目录。

文档评论走同一条路，只有头尾不同。`LarkChannel` 收到评论事件后，只处理 @ 了机器人、作者在名单里的那些；用 SDK 的评论接口取这条评论、
评论串里之前的回复和被选中的原文，另外取文档标题和（docx）正文，拼成一条消息：`chat_id` 是 `doc:<文档 token>`，会话线程是评论 id，`chat_type` 是 `doc_comment`。
之后从第 2 步接上。区别有四处：评论里只认 `/<agent> …` 和 `/stop` 两种指令；不发进度消息；只给 agent 不依赖聊天的回传动作（发文件、定时任务不给）；
答复按 `chat_id` 的前缀改走评论接口，拆成每条不超过 1000 字的纯文本回复（`src/infra/lark/doc-comment.ts`）。

运行期间的进度由通道主体自己生成，不依赖 agent：`ProgressReporter`（`src/app/progress-reporter.ts`）从统一事件流里的工具调用事件攒出一个视图（状态行 + 步骤列表），
交给一个「可以原地改写的地方」，由 `LARK_PROGRESS_MODE` 决定。默认是飞书自带的「思考过程」气泡（`src/infra/lark/progress-cot.ts`：只在有新步骤时追加事件，不重写），气泡建不出来时是卡片实体（`src/infra/lark/progress-card.ts`，可以无限次更新），建不了卡片时是一条文本消息（最多编辑 20 次，所以写得越来越稀）。
每一步显示的内容来自适配层给的 `detail`（工具输入里的一个字段），显示前在 `src/app/step-detail.ts` 去掉识别得出的凭据。

## 谁拥有什么状态

| 状态 | 归属 | 存放 |
|---|---|---|
| 会话：当前 agent、agent 会话 id、各 agent 的模型、对话边界 | 「群」或「群 + 话题」 | `sessions/` 下每个会话一个 JSON |
| 被点名问的 agent 在这个会话里自己的那一段：会话 id、看过谁的私密记忆 | 「群（+ 话题）+ agent」 | `sessions/`，键是会话的键加 `:agent:<id>`；`/new` 时删掉 |
| 会话最近一轮的原话、被点名问的 agent 答了什么（等着交给会话的 agent） | 会话 | 只在进程内存里（`AgentTurnRunner`），不落盘；去掉疑似凭据的行；`/new`、`/switch` 时清掉 |
| agent 自己的对话历史 | 各 agent CLI | 各 CLI 自己的目录，connector 只记会话 id |
| 记忆：摘要、画像、技能 | 用户和群，不属于 agent | `memories/` |
| 还没归档成摘要的对话 | 群（文档评论按文档） | 内存里，同时写在 `memories/.buffer/`，重启后读回 |
| 定时任务 | 创建者；记录了运行它的 agent 和模型 | `jobs/` |
| 任务报告下的追问：那一次运行的 agent、模型、会话 id、任务目录 | 那一条报告消息 | `sessions/`，和话题会话同一种记录，30 天没人追问后清掉 |
| 名单 | owner | `access-control.json` |

独立会话有三种：真正的话题（thread id 以 `omt_` 开头），回复某条定时任务报告形成的追问，以及文档里的一条评论串。其他引用回复留在所在群的会话里。

追问是这样接上的：任务跑完、报告发出后，connector 用报告的消息 id 记一条会话记录，内容是那次运行的 agent、模型、会话 id 和任务目录。
消息进来时先看它回复链的根是不是这样一条报告，是就把这条消息归到那条记录代表的会话，之后的指令、记忆、运行都按这个会话走。
所以每次运行各有一段追问，互不相干，群自己的 agent 会话也不受影响。记忆按追问单独记一个范围，和话题一样；在群自己的会话里发 `/new` 归档时，会把这些范围里还没归档的内容一并归档。运行本身没有带过任何人的私密画像，群里第一个追问的人可以接上它；这一点在 agent 启动前就记下，之后换人就按群聊的规则重开。

`/ask` 不改变会话归谁：被点名的 agent 在这个会话里另有一条自己的记录，用会话的工作目录。一次 `/ask` 把会话整个占住（`holdSession`）：从第一个被问的 agent 到最后一个，会话都算忙，别的轮次等它结束，`/stop` 在两个 agent 之间也管得到。
两边互相知道的只有两样东西，都由通道转交、都当作数据而不是指令：给被问的 agent 的是会话最近一轮的原话，给会话自己的 agent 的是别的 agent 答了什么。agent 之间没有别的通道，也不会自己发起对话。

会话 id 只对「创建它的 agent + 当时的工作目录」有效。换 agent、换目录都会开新会话，绝不把一个 agent 的会话 id 交给另一个。

## 适配层

适配无状态，只做两件事：把一次请求拼成命令行（`buildInvocation`），把该 CLI 的输出翻译成统一事件（`createEventParser`）。
另外提供能力声明、失败分类、可用性探测，可选提供列出模型。接口定义见 `src/ports/agent.ts`。

进程管理、超时、杀进程组、并发、会话记录、续会话失败后的重开，都在主体里，对所有 agent 一致。

### 新增一种 agent

1. 新建 `src/infra/agents/<id>.ts`，实现 `AgentAdapter`。先用真实 CLI 摸清：非交互运行方式、事件流格式、续会话参数、权限参数、能否不加载用户全局配置、能否禁止读取指定路径。还有一轮结束时会话的上下文占用从哪里拿：输出里有就放进 `usage` 事件的 `contextTokens`（一轮用掉的 token 是每次模型调用的总和，不是它），输出里没有就实现 `readContextUsage`，都拿不到就不给，角标里不显示这一项。
2. 在 `src/infra/agents/registry.ts` 的 `builtin()` 和 `src/infra/agents/ids.ts` 里登记。
3. 录一份该 CLI 的事件流样本放进 `test/fixtures/<id>/`，照着已有的 `test/adapter-*.test.ts` 写适配测试。
4. `npm run smoke -- <id>` 对真实 CLI 跑首轮加续会话。
5. 在 `docs/agents.md` 补上安装、登录和限制。

`src/app`、`src/domain`、`src/infra/lark` 不需要改；改了会被架构检查拦住。

## agent 怎么回传动作

agent 不通过 MCP 调用 connector。每一轮 connector 建一个目录，把其中一个文件的路径和一次性 token 通过环境变量交给 agent；
agent 往文件里追加一行 JSON，connector 在 agent 退出后校验并执行。动作里出现任何身份字段都会被拒绝：身份只来自飞书事件。
只读档没有回传通道。

## 一个会话能读哪些文件

每个会话的文件放在自己的目录里：附件在 `inbox/<会话>/`，工作目录在 `workdir/<会话>/`，临时目录在 `turns/c-<会话的摘要值>/`，每一轮在里面有自己的子目录 `turn-…/`，这一轮结束就删掉子目录。
交给 agent 的通常是这一轮自己的子目录，所以同一个会话的前后两轮也看不到对方的临时文件。
例外是会记住目录的 agent CLI（适配里声明 `keepsAddedDirs`）：它会记住会话里给过它的每个目录，其中一个不见了，之后的命令就全部失败，所以给它的是会话那一层目录，每一轮都在同一个位置。
`src/domain/chat-files.ts` 根据一轮自己的目录算出读取边界：connector 自己的状态一律禁止；`inbox/`、`turns/`、工作目录根这三个共用区域整体禁止，
只放行这一轮自己的目录。`AgentTurnRunner` 把边界放进每个请求（`deniedReadPaths`、`allowedReadPaths`），能禁止读取的适配把它翻译成自己 CLI 的参数，
不能的适配忽略它，并在能力声明里如实写 `readDeny: 'none'`。

「发文件」动作由 connector 自己读文件，不经过 agent 的沙箱，所以它用同一个边界再检查一次，对所有 agent 生效。
这一处的判断看的是文件本身而不是路径的写法：先打开文件，再沿目录逐级比对身份（设备号和 inode），然后把文件复制到 connector 自己的 `outbox/` 里，上传的是这份副本。
这样同一个位置的另一种路径写法、检查之后被换掉的符号链接、硬链接都带不出别的会话的文件。

定时任务和记忆归档各自在工作目录根下的 `_jobs/<任务>`、`_memory` 里运行。定时任务另外读得到它所属会话的工作目录，记忆归档只有自己的目录。
任务报告下的追问也在 `_jobs/<任务>` 里运行，能读的范围和那次运行一样，另外加上这个会话收到的附件。任务被删除或被同名的新任务取代时，这些追问的记录先被清掉，旧报告下的回复就不会再进到那个目录。
以上的「读不到」只对能禁止读取的 agent 成立。

## 并发和故障隔离

- 同一会话同一时刻只有一个 agent 进程。
- 全局和每种 agent 各有并发上限；先取 agent 自己的名额，再取全局名额，所以一种 agent 积压不会占住别的 agent。
- 每个子进程在自己的进程组里，超时先 SIGTERM 再 SIGKILL。agent 自身退出即视为这一轮结束，不等它留下的后台进程。
- 启动时逐个探测 agent，不可用的只停用它自己。
- 退出时先停止收消息，终止运行中的轮次并等待，最后兜底清理所有子进程组。
