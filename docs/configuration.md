# 配置说明

> 本文件由 `scripts/gen-config-doc.ts` 从 `src/config-schema.ts` 生成，不要手改。修改配置项后运行 `npm run gen:docs`。

配置写在 `<数据目录>/.env`（默认 `~/.lark-agent/.env`），也可以用同名环境变量。环境变量优先于 `.env`。
数据目录用环境变量 `LARK_CONNECTOR_HOME` 指定。启动时配置有误会直接报出变量名并退出，不会打印变量的值。

## 凭据和身份

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_APP_ID` | 必填 | 飞书应用的 App ID。 |
| `LARK_APP_SECRET` | 必填 | 飞书应用的 App Secret。只在本机使用，不会传给 agent 子进程。 |
| `LARK_OWNER_OPEN_ID` | (unset) | owner 的 open_id。只有 owner 能用 /access。 |

## Agent

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_DEFAULT_AGENT` | `codex` | 全局默认 agent。 |
| `LARK_AGENT_SANDBOX` | `workspace-write` | 全局默认权限档位：只读 / 可写工作目录 / 全权限。 可选值：`read-only`、`workspace-write`、`full-access`。 |
| `LARK_AGENT_TIMEOUT_MS` | `600000` | 单轮 agent 运行的超时（毫秒）。 |
| `LARK_MAX_CONCURRENT_TURNS` | `4` | 同时运行的 agent 进程总数上限。 |
| `LARK_AGENT_MAX_CONCURRENT` | `2` | 每种 agent 同时运行的进程数上限。 |
| `LARK_HANDOFF_TIMEOUT_MS` | `120000` | 交接总结的超时（毫秒），超时后退回直接切。/compact 写摘要也用这个时限，超时则不压缩。 |
| `LARK_AGENT_CWD` | <home>/workdir | 工作目录根：每个会话在它下面有自己的子目录。要用一个只给 connector 用的目录。 |
| `LARK_AGENT_RULES_FILE` | ~/.claude/CLAUDE.md | 规则文件：内容在每个新会话开头注入给所有 agent。留空关闭。 |

## 消息

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_PROGRESS_FIRST_DELAY_MS` | `30000` | 一轮运行多久后才发进度消息（毫秒）。 |
| `LARK_PROGRESS_MAX_UPDATES` | `15` | 进度退回文本消息时，这条消息最多写几次（含第一次发送）。上限 20：飞书一条消息最多编辑 20 次，留一次给结束时的收尾。进度卡片不受这个次数限制。设 0 关闭进度（卡片和文本都不发）。 |
| `LARK_PROGRESS_MIN_INTERVAL_MS` | `15000` | 进度退回文本消息时，头两次写入的间隔（毫秒）。之后每次间隔比上一次长三成。进度卡片固定为有新步骤时最快 3 秒刷新一次。 |
| `LARK_PROGRESS_CARD` | `true` | 进度用卡片展示：一行状态，步骤收在可展开的面板里。需要应用有 cardkit:card:write 权限；建不了卡片时自动退回文本消息。已由 LARK_PROGRESS_MODE 取代：没有设置 LARK_PROGRESS_MODE 时，这里设 false 等于 LARK_PROGRESS_MODE=text。 |
| `LARK_PROGRESS_MODE` | cot | 长任务的进度怎么展示。cot（默认）：飞书自带的「思考过程」气泡，每个步骤是气泡里的一项，结束后自动收起（这个接口飞书没有公开文档，不是每个租户和应用都能用；用不了时自动退回卡片，10 分钟后再试）；card：卡片，一行状态加可展开的步骤；text：一条不断改写的文本消息；off：不展示进度。 可选值：`cot`、`card`、`text`、`off`。 |
| `LARK_PROGRESS_STEP_DETAIL` | `auto` | 进度卡片的步骤显示到什么程度。names：只显示工具名；commands：执行命令的步骤另外显示用了哪些程序（如 git status、npm test），参数全部不显示；detail：显示命令、路径、搜索词等摘要，显示前去掉识别得出的凭据（识别靠写法，不保证干净）。auto：单聊用 detail，群聊用 commands。 可选值：`auto`、`names`、`commands`、`detail`。 |
| `LARK_CONNECTION_WATCH` | `true` | 电脑休眠醒来或换了网络之后，主动重建和飞书的长连接，不等旧连接自己超时。适合装在笔记本上的实例。设 false 关闭，连接仍会自行恢复，只是可能要等几分钟。记忆的自动归档和定时任务也按同一个探测等电脑醒来并联网后再运行，发不出去的答复和任务报告按它等联网后补发；设 false 时不做联网探测（电脑刚醒来的那一次任务扫描仍然不启动任务），补发只按时间间隔重试。 |
| `LARK_ACK_EMOJI` | `MeMeMe` | 群里收到消息时加的确认表情，答复发出后撤掉。没有 @ 机器人的群消息（群在免 @ 名单里时）不在收到时加，等 agent 开始调用工具才加。留空关闭。 |
| `LARK_DOC_COMMENT_ACK_EMOJI` | `THUMBSUP` | 文档评论里 @ 机器人后，加在那条评论上的确认表情。留空关闭。 |
| `LARK_TEXT_CHUNK_LIMIT` | `4000` | 单条文本消息的最大字符数，超出自动分段。 |

## 可靠性

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_FEISHU_API_TIMEOUT_MS` | `30000` | 飞书 API 调用超时。 |
| `LARK_FEISHU_API_RETRY_ATTEMPTS` | `3` | 飞书 API 重试次数。 |
| `LARK_FEISHU_API_RETRY_BASE_DELAY_MS` | `250` | 飞书 API 重试的基础间隔。 |
| `LARK_DOWNLOAD_TIMEOUT_MS` | `60000` | 入站附件下载超时。 |
| `LARK_DOWNLOAD_MAX_BYTES` | `26214400` | 入站附件大小上限。 |
| `LARK_QUEUE_HANDLER_TIMEOUT_MS` | `0` | 每个会话队列的处理超时；0 关闭（默认）。agent 进程自身已有超时，队列再设超时会让同一会话的两轮重叠运行。 |
| `LARK_REPLY_OBLIGATION_TIMEOUT_MS` | max(60000, LARK_AGENT_TIMEOUT_MS + 60000) | 等待可见回复的最长时间。 |

## 引用内容

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_QUOTED_CONTEXT_MAX_DEPTH` | `4` | 引用消息向上追溯的最大层数。 |
| `LARK_QUOTED_CONTEXT_MAX_BYTES` | `12000` | 引用上下文的最大字节数。 |
| `LARK_QUOTED_CARD_USER_FETCH_ENABLED` | `true` | 是否用本机 lark-cli 以用户身份读取被引用的卡片内容。 |
| `LARK_QUOTED_CARD_USER_FETCH_COMMAND` | `lark-cli` | 读取被引用卡片所用的命令。 |
| `LARK_QUOTED_CARD_USER_FETCH_TIMEOUT_MS` | `10000` | 读取被引用卡片的超时。 |
| `LARK_QUOTED_CARD_USER_FETCH_MAX_BYTES` | `262144` | 读取被引用卡片的输出上限。 |

## 资源和缓存

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_CARD_CONTEXT_CACHE_SIZE` | `200` | 卡片上下文缓存条数。 |
| `LARK_CARD_CONTEXT_CACHE_TTL_MS` | `1800000` | 卡片上下文缓存有效期。 |
| `LARK_CHAT_TYPE_CACHE_SIZE` | `1000` | 会话类型缓存条数。 |
| `LARK_NAME_CACHE_SIZE` | `1000` | 用户显示名缓存条数。 |
| `LARK_BOT_MESSAGE_TRACKER_SIZE` | `500` | 跟踪的机器人消息条数。 |
| `LARK_LATEST_MESSAGE_TRACKER_SIZE` | `1000` | 跟踪的最新入站消息条数。 |
| `LARK_INBOX_MAX_AGE_HOURS` | `168` | 入站附件保留的最长小时数；0 不按时间清理。 |
| `LARK_INBOX_MAX_BYTES` | `209715200` | 入站附件目录的总大小上限；0 不按大小清理。 |
| `LARK_LOG_MAX_BYTES` | `5242880` | 单个日志文件的大小上限。 |
| `LARK_LOG_MAX_FILES` | `5` | 保留的日志文件数。 |
| `LARK_LOG_ARCHIVE_RETENTION_MONTHS` | `6` | 日志归档保留月数。 |
| `LARK_CRON_TIMEZONE` | system timezone | 新建定时任务的默认 IANA 时区，也用于本地日志时间戳。 |

## 记忆

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_MEMORY_ENABLED` | `true` | 是否开启记忆（对话缓冲、摘要、用户画像、检索注入）。 |
| `LARK_MEMORY_TIMEOUT_MS` | `300000` | 一次归档摘要或画像提炼最长运行多久（毫秒）。到时间就终止，稍后重试，待归档的对话不会丢。和聊天回合的 LARK_AGENT_TIMEOUT_MS 分开：摘要不需要那么久，卡住时也不该占着一个 agent 进程。 |
| `LARK_MEMORY_AGENT` | (LARK_DEFAULT_AGENT) | 负责归档摘要和画像提炼的 agent，默认与全局默认 agent 相同。 |
| `LARK_MIN_SEARCH_SCORE` | `0.3` | 摘要和技能检索结果的最低相关度分数（0 到 1）。 |
| `LARK_MAX_SEARCH_RESULTS` | `2` | 每个范围每轮最多注入几条检索结果。 |
| `LARK_INACTIVITY_HOURS` | `3` | 会话闲置多少小时后自动把缓冲归档成摘要。 |
| `LARK_MAX_EPISODE_BYTES` | `65536` | 单个摘要文件的最大字节数，超出截断；0 不限制。 |
| `LARK_MAX_EPISODE_FILES_PER_SCOPE` | `200` | 每个会话或话题保留的摘要文件数上限，超出删最旧的；0 不限制。 |
| `LARK_MAX_EPISODE_SCOPE_BYTES` | `10485760` | 每个会话或话题保留的摘要总字节数上限；0 不限制。 |
| `LARK_PROFILE_DISTILLATION_ENABLED` | `false` | 是否从近期摘要自动提炼用户画像。 |
| `LARK_PROFILE_DISTILLATION_MIN_EPISODES` | `3` | 至少有几条摘要才开始提炼画像。 |
| `LARK_PROFILE_DISTILLATION_MAX_EPISODES` | `5` | 一次提炼最多使用最近几条摘要。 |
| `LARK_PROFILE_DISTILLATION_COOLDOWN_MS` | `86400000` | 同一用户两次画像提炼之间的最短间隔（毫秒）。 |
| `LARK_MEMORY_DEDUP_WINDOW_MS` | `1800000` | 同一会话内，没有变化的记忆内容在这段时间内不重复注入（毫秒）；0 关闭去重。 |

## 定时任务

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_CRON_ENABLED` | `true` | 是否开启定时任务（按计划运行并把报告发到目标会话）。 |
| `LARK_CRON_SCAN_INTERVAL` | `60` | 扫描到期任务的间隔（秒），最小 5。 |
| `LARK_CRON_MAX_LATENESS_HOURS` | `6` | 启动时补跑错过的任务：只补最近一次，且错过的时间不超过这么多小时。 |
| `LARK_CRON_MIN_INTERVAL_MINUTES` | `5` | 定时任务两次运行之间最短隔多少分钟。能和机器人对话的人都能创建任务，每次运行都是一轮 agent，所以有个下限；更密的时间表在创建和修改时会被拒绝，已有的任务不受影响。最小 1。 |
| `LARK_CRON_MAX_JOBS_PER_USER` | `50` | 每个用户最多能创建的定时任务数。 |

## 按 agent 配置

`<ID>` 是大写的 agent id：`CODEX`、`CLAUDE`、`AGY`。没有单独配置时使用上面的全局值。

| 变量 | 默认值 | 说明 |
|---|---|---|
| `LARK_AGENT_<ID>_ENABLED` | `true` | 是否启用该 agent。 |
| `LARK_AGENT_<ID>_COMMAND` | (adapter default) | 该 agent 的命令名或路径。 |
| `LARK_AGENT_<ID>_MODEL` | (CLI default) | 该 agent 的默认模型。 |
| `LARK_AGENT_<ID>_SUMMARY_MODEL` | (adapter default, else the default model) | 该 agent 写记忆摘要、提炼画像时用的模型，一般填便宜的那个。可以写别名。不设时用适配自带的（没有就用默认模型）。对话和切换 agent 的交接总结不受影响。 |
| `LARK_AGENT_<ID>_MODEL_ALIASES` | {} | 模型别名表，JSON 对象，例如 {"neon":"gemini-4-neon-high"}。 |
| `LARK_AGENT_<ID>_SANDBOX` | (LARK_AGENT_SANDBOX) | 该 agent 的权限档位，覆盖全局默认。 可选值：`read-only`、`workspace-write`、`full-access`。 |
| `LARK_AGENT_<ID>_INHERIT_USER_CONFIG` | `false` | 是否让该 agent 加载你的全局配置、hooks、插件和 MCP。 |
| `LARK_AGENT_<ID>_MAX_CONCURRENT` | (LARK_AGENT_MAX_CONCURRENT) | 该 agent 同时运行的进程数上限。 |
