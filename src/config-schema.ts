import os from 'node:os';
import path from 'node:path';
import { SANDBOX_LEVELS } from './domain/sandbox.js';

/**
 * Single source of truth for every supported environment variable.
 * `.env.example` and the configuration docs are generated from this file.
 */
export type ConfigKind = 'string' | 'int' | 'float' | 'bool' | 'choice' | 'record';

export interface ConfigContext {
  home: string;
  /** Values already resolved earlier in the list (by field name). */
  get(field: string): unknown;
}

export interface ConfigItem {
  env: string;
  field: string;
  kind: ConfigKind;
  group: string;
  zh: string;
  en: string;
  required?: boolean;
  sensitive?: boolean;
  /** Empty string means "explicitly off" and resolves to null. */
  emptyIsNull?: boolean;
  /** Empty string is a meaningful value and is kept as ''. */
  emptyAllowed?: boolean;
  nullable?: boolean;
  choices?: readonly string[];
  min?: number;
  /** Upper bound, used by the `float` kind. */
  max?: number;
  default?: unknown | ((ctx: ConfigContext) => unknown);
  defaultDisplay?: string;
}

const item = (i: ConfigItem): ConfigItem => i;

export const GLOBAL_CONFIG_ITEMS: readonly ConfigItem[] = [
  item({ env: 'LARK_APP_ID', field: 'appId', kind: 'string', group: 'Credentials', required: true,
    zh: '飞书应用的 App ID。', en: 'Feishu/Lark app id.' }),
  item({ env: 'LARK_APP_SECRET', field: 'appSecret', kind: 'string', group: 'Credentials', required: true, sensitive: true,
    zh: '飞书应用的 App Secret。只在本机使用，不会传给 agent 子进程。', en: 'Feishu/Lark app secret. Never passed to agent child processes.' }),
  item({ env: 'LARK_OWNER_OPEN_ID', field: 'ownerOpenId', kind: 'string', group: 'Credentials', nullable: true, default: null, defaultDisplay: '(unset)',
    zh: 'owner 的 open_id。只有 owner 能用 /access。', en: 'Owner open_id. Only the owner may use /access.' }),

  item({ env: 'LARK_DEFAULT_AGENT', field: 'defaultAgent', kind: 'string', group: 'Agents', default: 'codex',
    zh: '全局默认 agent。', en: 'Default agent for chats with no other setting.' }),
  item({ env: 'LARK_AGENT_SANDBOX', field: 'agentSandbox', kind: 'choice', choices: SANDBOX_LEVELS, group: 'Agents', default: 'workspace-write',
    zh: '全局默认权限档位：只读 / 可写工作目录 / 全权限。', en: 'Default permission tier for all agents.' }),
  item({ env: 'LARK_AGENT_TIMEOUT_MS', field: 'agentTimeoutMs', kind: 'int', min: 1000, group: 'Agents', default: 600_000,
    zh: '单轮 agent 运行的超时（毫秒）。', en: 'Timeout for one agent turn in milliseconds.' }),
  item({ env: 'LARK_MAX_CONCURRENT_TURNS', field: 'maxConcurrentTurns', kind: 'int', min: 1, group: 'Agents', default: 4,
    zh: '同时运行的 agent 进程总数上限。', en: 'Maximum agent processes running at once.' }),
  item({ env: 'LARK_AGENT_MAX_CONCURRENT', field: 'agentMaxConcurrent', kind: 'int', min: 1, group: 'Agents', default: 2,
    zh: '每种 agent 同时运行的进程数上限。', en: 'Maximum concurrent processes per agent.' }),
  item({ env: 'LARK_HANDOFF_TIMEOUT_MS', field: 'handoffTimeoutMs', kind: 'int', min: 1000, group: 'Agents', default: 120_000,
    zh: '交接总结的超时（毫秒），超时后退回直接切。/compact 写摘要也用这个时限，超时则不压缩。', en: 'Timeout for the handoff summary run, and for the summary run of /compact.' }),
  item({ env: 'LARK_AGENT_CWD', field: 'agentCwd', kind: 'string', group: 'Agents',
    default: (ctx: ConfigContext) => path.join(ctx.home, 'workdir'), defaultDisplay: '<home>/workdir',
    zh: '工作目录根：每个会话在它下面有自己的子目录。要用一个只给 connector 用的目录。',
    en: 'Work directory root: each chat gets its own subdirectory under it. Use a directory dedicated to the connector.' }),
  item({ env: 'LARK_AGENT_RULES_FILE', field: 'agentRulesFile', kind: 'string', group: 'Agents', emptyIsNull: true, nullable: true,
    default: () => path.join(os.homedir(), '.claude', 'CLAUDE.md'), defaultDisplay: '~/.claude/CLAUDE.md',
    zh: '规则文件：内容在每个新会话开头注入给所有 agent。留空关闭。', en: 'Rules file injected at the start of every new session. Empty disables it.' }),

  item({ env: 'LARK_PROGRESS_FIRST_DELAY_MS', field: 'progressFirstDelayMs', kind: 'int', min: 0, group: 'Messaging', default: 30_000,
    zh: '一轮运行多久后才发进度消息（毫秒）。', en: 'Delay before the progress message is sent.' }),
  item({ env: 'LARK_PROGRESS_MAX_UPDATES', field: 'progressMaxUpdates', kind: 'int', min: 0, max: 20, group: 'Messaging', default: 15,
    zh: '进度退回文本消息时，这条消息最多写几次（含第一次发送）。上限 20：飞书一条消息最多编辑 20 次，留一次给结束时的收尾。进度卡片不受这个次数限制。设 0 关闭进度（卡片和文本都不发）。',
    en: 'When progress falls back to a text message: maximum writes of that message, the first send included. The progress card is not limited by it. 0 disables progress altogether.' }),
  item({ env: 'LARK_PROGRESS_MIN_INTERVAL_MS', field: 'progressMinIntervalMs', kind: 'int', min: 0, group: 'Messaging', default: 15_000,
    zh: '进度退回文本消息时，头两次写入的间隔（毫秒）。之后每次间隔比上一次长三成。进度卡片固定为有新步骤时最快 3 秒刷新一次。', en: 'Text fallback only: gap between the first two progress writes; each later gap is 30% longer.' }),
  item({ env: 'LARK_PROGRESS_CARD', field: 'progressCard', kind: 'bool', group: 'Messaging', default: true,
    zh: '进度用卡片展示：一行状态，步骤收在可展开的面板里。需要应用有 cardkit:card:write 权限；建不了卡片时自动退回文本消息。已由 LARK_PROGRESS_MODE 取代：没有设置 LARK_PROGRESS_MODE 时，这里设 false 等于 LARK_PROGRESS_MODE=text。',
    en: 'Show progress as a card with a collapsible step list. Needs the cardkit:card:write permission; falls back to a text message when a card cannot be created. Superseded by LARK_PROGRESS_MODE: false means LARK_PROGRESS_MODE=text while that is not set.' }),
  item({ env: 'LARK_PROGRESS_MODE', field: 'progressMode', kind: 'choice', choices: ['cot', 'card', 'text', 'off'], group: 'Messaging',
    // The older switch still counts while no mode is chosen: it has to stand before this item.
    default: (ctx: ConfigContext) => (ctx.get('progressCard') === false ? 'text' : 'cot'), defaultDisplay: 'cot',
    zh: '长任务的进度怎么展示。cot（默认）：飞书自带的「思考过程」气泡，每个步骤是气泡里的一项，结束后自动收起（这个接口飞书没有公开文档，不是每个租户和应用都能用；用不了时自动退回卡片，10 分钟后再试）；card：卡片，一行状态加可展开的步骤；text：一条不断改写的文本消息；off：不展示进度。',
    en: 'How the progress of a long turn is shown. cot (default): Feishu\'s own "thinking" bubble (an interface that is not publicly documented and not open to every tenant and app; falls back to the card when it cannot be used); card: a card with a status line and a collapsible step list; text: one text message rewritten in place; off: no progress.' }),
  item({ env: 'LARK_PROGRESS_STEP_DETAIL', field: 'progressStepDetail', kind: 'choice', choices: ['auto', 'names', 'commands', 'detail'], group: 'Messaging', default: 'auto',
    zh: '进度卡片的步骤显示到什么程度。names：只显示工具名；commands：执行命令的步骤另外显示用了哪些程序（如 git status、npm test），参数全部不显示；detail：显示命令、路径、搜索词等摘要，显示前去掉识别得出的凭据（识别靠写法，不保证干净）。auto：单聊用 detail，群聊用 commands。',
    en: 'How much a step in the progress card shows. names: the tool only; commands: also which programs a shell command runs, never their arguments; detail: the command, path or query, with recognised secrets removed (by pattern only). auto: detail in direct chats, commands elsewhere.' }),

  item({ env: 'LARK_CONNECTION_WATCH', field: 'connectionWatch', kind: 'bool', group: 'Messaging', default: true,
    zh: '电脑休眠醒来或换了网络之后，主动重建和飞书的长连接，不等旧连接自己超时。适合装在笔记本上的实例。设 false 关闭，连接仍会自行恢复，只是可能要等几分钟。记忆的自动归档和定时任务也按同一个探测等电脑醒来并联网后再运行，发不出去的答复和任务报告按它等联网后补发；设 false 时不做联网探测（电脑刚醒来的那一次任务扫描仍然不启动任务），补发只按时间间隔重试。',
    en: 'After the machine wakes up or joins another network, make the long connection to Feishu anew at once instead of waiting for the old one to time out. false: the connection still recovers by itself, within a few minutes. The automatic archiving of conversations waits by the same probe until the machine is awake and online; with false it runs as soon as it is due. Scheduled jobs wait the same way, and an answer or a job report that could not be sent waits by this probe before it is sent again; with false nothing is probed (the one job scan right after a wake-up still starts nothing) and a failed send is retried by time alone.' }),

  // Keys below keep the names and defaults of codex-lark-plugin v2.22.0 because the ported channel code reads them.
  item({ env: 'LARK_ACK_EMOJI', field: 'ackEmoji', kind: 'string', group: 'Messaging', default: 'MeMeMe', emptyAllowed: true,
    zh: '群里收到消息时加的确认表情，答复发出后撤掉。没有 @ 机器人的群消息（群在免 @ 名单里时）不在收到时加，等 agent 开始调用工具才加。留空关闭。', en: 'Acknowledgement reaction added on receive in groups and removed once the reply is out. A group message that did not mention the bot gets it only when the agent starts a tool call. Empty disables it.' }),
  item({ env: 'LARK_DOC_COMMENT_ACK_EMOJI', field: 'docCommentAckEmoji', kind: 'string', group: 'Messaging', default: 'THUMBSUP', emptyAllowed: true,
    zh: '文档评论里 @ 机器人后，加在那条评论上的确认表情。留空关闭。', en: 'Acknowledgement reaction added to a document comment that mentions the bot. Empty disables it.' }),
  item({ env: 'LARK_TEXT_CHUNK_LIMIT', field: 'textChunkLimit', kind: 'int', min: 1, group: 'Messaging', default: 4_000,
    zh: '单条文本消息的最大字符数，超出自动分段。', en: 'Maximum characters per text message.' }),
  item({ env: 'LARK_FEISHU_API_TIMEOUT_MS', field: 'feishuApiTimeoutMs', kind: 'int', min: 1, group: 'Reliability', default: 30_000,
    zh: '飞书 API 调用超时。', en: 'Feishu API call timeout.' }),
  item({ env: 'LARK_FEISHU_API_RETRY_ATTEMPTS', field: 'feishuApiRetryAttempts', kind: 'int', min: 1, group: 'Reliability', default: 3,
    zh: '飞书 API 重试次数。', en: 'Feishu API retry attempts.' }),
  item({ env: 'LARK_FEISHU_API_RETRY_BASE_DELAY_MS', field: 'feishuApiRetryBaseDelayMs', kind: 'int', min: 0, group: 'Reliability', default: 250,
    zh: '飞书 API 重试的基础间隔。', en: 'Base delay between Feishu API retries.' }),
  item({ env: 'LARK_DOWNLOAD_TIMEOUT_MS', field: 'downloadTimeoutMs', kind: 'int', min: 1, group: 'Reliability', default: 60_000,
    zh: '入站附件下载超时。', en: 'Inbound attachment download timeout.' }),
  item({ env: 'LARK_DOWNLOAD_MAX_BYTES', field: 'downloadMaxBytes', kind: 'int', min: 1, group: 'Reliability', default: 25 * 1_024 * 1_024,
    zh: '入站附件大小上限。', en: 'Inbound attachment size limit.' }),
  item({ env: 'LARK_QUEUE_HANDLER_TIMEOUT_MS', field: 'queueHandlerTimeoutMs', kind: 'int', min: 0, group: 'Reliability',
    default: 0,
    zh: '每个会话队列的处理超时；0 关闭（默认）。agent 进程自身已有超时，队列再设超时会让同一会话的两轮重叠运行。',
    en: 'Per-conversation queue handler timeout; 0 (default) disables it. Agent runs have their own timeout; a queue timeout would let two turns of one conversation overlap.' }),
  item({ env: 'LARK_REPLY_OBLIGATION_TIMEOUT_MS', field: 'replyObligationTimeoutMs', kind: 'int', min: 0, group: 'Reliability',
    default: (ctx: ConfigContext) => Math.max(60_000, Number(ctx.get('agentTimeoutMs')) + 60_000), defaultDisplay: 'max(60000, LARK_AGENT_TIMEOUT_MS + 60000)',
    zh: '等待可见回复的最长时间。', en: 'Maximum wait for a visible reply.' }),
  item({ env: 'LARK_QUOTED_CONTEXT_MAX_DEPTH', field: 'quotedContextMaxDepth', kind: 'int', min: 0, group: 'Quoted context', default: 4,
    zh: '引用消息向上追溯的最大层数。', en: 'Maximum depth when following quoted messages.' }),
  item({ env: 'LARK_QUOTED_CONTEXT_MAX_BYTES', field: 'quotedContextMaxBytes', kind: 'int', min: 0, group: 'Quoted context', default: 12_000,
    zh: '引用上下文的最大字节数。', en: 'Maximum bytes of quoted context.' }),
  item({ env: 'LARK_QUOTED_CARD_USER_FETCH_ENABLED', field: 'quotedCardUserFetchEnabled', kind: 'bool', group: 'Quoted context', default: true,
    zh: '是否用本机 lark-cli 以用户身份读取被引用的卡片内容。', en: 'Fetch quoted card content with the local lark-cli as the user.' }),
  item({ env: 'LARK_QUOTED_CARD_USER_FETCH_COMMAND', field: 'quotedCardUserFetchCommand', kind: 'string', group: 'Quoted context', default: 'lark-cli',
    zh: '读取被引用卡片所用的命令。', en: 'Command used to fetch quoted cards.' }),
  item({ env: 'LARK_QUOTED_CARD_USER_FETCH_TIMEOUT_MS', field: 'quotedCardUserFetchTimeoutMs', kind: 'int', min: 1, group: 'Quoted context', default: 10_000,
    zh: '读取被引用卡片的超时。', en: 'Timeout for fetching quoted cards.' }),
  item({ env: 'LARK_QUOTED_CARD_USER_FETCH_MAX_BYTES', field: 'quotedCardUserFetchMaxBytes', kind: 'int', min: 1, group: 'Quoted context', default: 256 * 1_024,
    zh: '读取被引用卡片的输出上限。', en: 'Output limit when fetching quoted cards.' }),
  item({ env: 'LARK_CARD_CONTEXT_CACHE_SIZE', field: 'cardContextCacheSize', kind: 'int', min: 1, group: 'Resource governance', default: 200,
    zh: '卡片上下文缓存条数。', en: 'Card context cache size.' }),
  item({ env: 'LARK_CARD_CONTEXT_CACHE_TTL_MS', field: 'cardContextCacheTtlMs', kind: 'int', min: 1, group: 'Resource governance', default: 30 * 60 * 1_000,
    zh: '卡片上下文缓存有效期。', en: 'Card context cache TTL.' }),
  item({ env: 'LARK_CHAT_TYPE_CACHE_SIZE', field: 'chatTypeCacheSize', kind: 'int', min: 1, group: 'Resource governance', default: 1_000,
    zh: '会话类型缓存条数。', en: 'Chat type cache size.' }),
  item({ env: 'LARK_NAME_CACHE_SIZE', field: 'nameCacheSize', kind: 'int', min: 1, group: 'Resource governance', default: 1_000,
    zh: '用户显示名缓存条数。', en: 'Display name cache size.' }),
  item({ env: 'LARK_BOT_MESSAGE_TRACKER_SIZE', field: 'botMessageTrackerSize', kind: 'int', min: 1, group: 'Resource governance', default: 500,
    zh: '跟踪的机器人消息条数。', en: 'Tracked bot message count.' }),
  item({ env: 'LARK_LATEST_MESSAGE_TRACKER_SIZE', field: 'latestMessageTrackerSize', kind: 'int', min: 1, group: 'Resource governance', default: 1_000,
    zh: '跟踪的最新入站消息条数。', en: 'Tracked latest inbound message count.' }),
  item({ env: 'LARK_INBOX_MAX_AGE_HOURS', field: 'inboxMaxAgeHours', kind: 'int', min: 0, group: 'Resource governance', default: 168,
    zh: '入站附件保留的最长小时数；0 不按时间清理。', en: 'Maximum age of downloaded attachments in hours; 0 disables age-based cleanup.' }),
  item({ env: 'LARK_INBOX_MAX_BYTES', field: 'inboxMaxBytes', kind: 'int', min: 0, group: 'Resource governance', default: 200 * 1_024 * 1_024,
    zh: '入站附件目录的总大小上限；0 不按大小清理。', en: 'Total size limit of the attachment inbox; 0 disables size-based cleanup.' }),
  item({ env: 'LARK_LOG_MAX_BYTES', field: 'logMaxBytes', kind: 'int', min: 1, group: 'Resource governance', default: 5 * 1_024 * 1_024,
    zh: '单个日志文件的大小上限。', en: 'Maximum size of one log file.' }),
  item({ env: 'LARK_LOG_MAX_FILES', field: 'logMaxFiles', kind: 'int', min: 1, group: 'Resource governance', default: 5,
    zh: '保留的日志文件数。', en: 'Number of rotated log files kept.' }),
  item({ env: 'LARK_LOG_ARCHIVE_RETENTION_MONTHS', field: 'logArchiveRetentionMonths', kind: 'int', min: 0, group: 'Resource governance', default: 6,
    zh: '日志归档保留月数。', en: 'Months of log archives kept.' }),
  item({ env: 'LARK_CRON_TIMEZONE', field: 'cronTimezone', kind: 'string', group: 'Resource governance',
    default: () => Intl.DateTimeFormat().resolvedOptions().timeZone, defaultDisplay: 'system timezone',
    zh: '新建定时任务的默认 IANA 时区，也用于本地日志时间戳。', en: 'Default IANA timezone for new scheduled jobs; also used for local log timestamps.' }),

  item({ env: 'LARK_MEMORY_ENABLED', field: 'memoryEnabled', kind: 'bool', group: 'Memory', default: true,
    zh: '是否开启记忆（对话缓冲、摘要、用户画像、检索注入）。', en: 'Enable memory: conversation buffer, summaries, user profiles and retrieval.' }),
  item({ env: 'LARK_MEMORY_TIMEOUT_MS', field: 'memoryTimeoutMs', kind: 'int', min: 10_000, group: 'Memory', default: 300_000,
    zh: '一次归档摘要或画像提炼最长运行多久（毫秒）。到时间就终止，稍后重试，待归档的对话不会丢。和聊天回合的 LARK_AGENT_TIMEOUT_MS 分开：摘要不需要那么久，卡住时也不该占着一个 agent 进程。',
    en: 'How long one summary or profile distillation may run. It is stopped then and tried again later; nothing waiting to be archived is lost. Separate from LARK_AGENT_TIMEOUT_MS: a summary needs far less, and one that hangs should not hold an agent process.' }),
  item({ env: 'LARK_MEMORY_AGENT', field: 'memoryAgent', kind: 'string', group: 'Memory',
    default: (ctx: ConfigContext) => ctx.get('defaultAgent'), defaultDisplay: '(LARK_DEFAULT_AGENT)',
    zh: '负责归档摘要和画像提炼的 agent，默认与全局默认 agent 相同。', en: 'Agent that writes summaries and distills profiles. Defaults to the default agent.' }),
  // Keys below keep the names and defaults of codex-lark-plugin v2.22.0 because the ported memory code reads them.
  item({ env: 'LARK_MIN_SEARCH_SCORE', field: 'minSearchScore', kind: 'float', min: 0, max: 1, group: 'Memory', default: 0.3,
    zh: '摘要和技能检索结果的最低相关度分数（0 到 1）。', en: 'Minimum relevance score (0 to 1) for retrieved summaries and skills.' }),
  item({ env: 'LARK_MAX_SEARCH_RESULTS', field: 'maxSearchResults', kind: 'int', min: 1, group: 'Memory', default: 2,
    zh: '每个范围每轮最多注入几条检索结果。', en: 'Maximum search results injected per scope in one turn.' }),
  item({ env: 'LARK_INACTIVITY_HOURS', field: 'inactivityHours', kind: 'int', min: 1, group: 'Memory', default: 3,
    zh: '会话闲置多少小时后自动把缓冲归档成摘要。', en: 'Hours of inactivity before the conversation buffer is flushed into a summary.' }),
  item({ env: 'LARK_MAX_EPISODE_BYTES', field: 'maxEpisodeBytes', kind: 'int', min: 0, group: 'Memory', default: 64 * 1_024,
    zh: '单个摘要文件的最大字节数，超出截断；0 不限制。', en: 'Maximum bytes of one summary file; longer content is truncated. 0 disables the cap.' }),
  item({ env: 'LARK_MAX_EPISODE_FILES_PER_SCOPE', field: 'maxEpisodeFilesPerScope', kind: 'int', min: 0, group: 'Memory', default: 200,
    zh: '每个会话或话题保留的摘要文件数上限，超出删最旧的；0 不限制。', en: 'Summary files kept per chat or thread; the oldest are removed first. 0 disables the limit.' }),
  item({ env: 'LARK_MAX_EPISODE_SCOPE_BYTES', field: 'maxEpisodeScopeBytes', kind: 'int', min: 0, group: 'Memory', default: 10 * 1_024 * 1_024,
    zh: '每个会话或话题保留的摘要总字节数上限；0 不限制。', en: 'Total summary bytes kept per chat or thread. 0 disables the limit.' }),
  item({ env: 'LARK_PROFILE_DISTILLATION_ENABLED', field: 'profileDistillationEnabled', kind: 'bool', group: 'Memory', default: false,
    zh: '是否从近期摘要自动提炼用户画像。', en: 'Distill user profiles from recent summaries.' }),
  item({ env: 'LARK_PROFILE_DISTILLATION_MIN_EPISODES', field: 'profileDistillationMinEpisodes', kind: 'int', min: 1, group: 'Memory', default: 3,
    zh: '至少有几条摘要才开始提炼画像。', en: 'Minimum summaries required before a profile is distilled.' }),
  item({ env: 'LARK_PROFILE_DISTILLATION_MAX_EPISODES', field: 'profileDistillationMaxEpisodes', kind: 'int', min: 1, group: 'Memory', default: 5,
    zh: '一次提炼最多使用最近几条摘要。', en: 'Maximum recent summaries used in one distillation.' }),
  item({ env: 'LARK_PROFILE_DISTILLATION_COOLDOWN_MS', field: 'profileDistillationCooldownMs', kind: 'int', min: 0, group: 'Memory', default: 24 * 60 * 60 * 1_000,
    zh: '同一用户两次画像提炼之间的最短间隔（毫秒）。', en: 'Per-user cooldown between profile distillations in milliseconds.' }),
  item({ env: 'LARK_MEMORY_DEDUP_WINDOW_MS', field: 'memoryDedupWindowMs', kind: 'int', min: 0, group: 'Memory', default: 30 * 60 * 1_000,
    zh: '同一会话内，没有变化的记忆内容在这段时间内不重复注入（毫秒）；0 关闭去重。', en: 'Window in which unchanged memory blocks are not injected again. 0 disables deduplication.' }),

  // LARK_CRON_SCAN_INTERVAL keeps the name, unit and default of codex-lark-plugin v2.22.0. LARK_CRON_TIMEZONE is listed above.
  item({ env: 'LARK_CRON_ENABLED', field: 'cronEnabled', kind: 'bool', group: 'Scheduled jobs', default: true,
    zh: '是否开启定时任务（按计划运行并把报告发到目标会话）。', en: 'Enable scheduled jobs: run on schedule and send the report to the target chat.' }),
  item({ env: 'LARK_CRON_SCAN_INTERVAL', field: 'cronScanIntervalSeconds', kind: 'int', min: 5, group: 'Scheduled jobs', default: 60,
    zh: '扫描到期任务的间隔（秒），最小 5。', en: 'Seconds between scans for due jobs. Minimum 5.' }),
  item({ env: 'LARK_CRON_MAX_LATENESS_HOURS', field: 'cronMaxLatenessHours', kind: 'int', min: 0, group: 'Scheduled jobs', default: 6,
    zh: '启动时补跑错过的任务：只补最近一次，且错过的时间不超过这么多小时。', en: 'On startup a missed run is made up only if it is at most this many hours late (latest slot only).' }),
  item({ env: 'LARK_CRON_MIN_INTERVAL_MINUTES', field: 'cronMinIntervalMinutes', kind: 'int', min: 1, group: 'Scheduled jobs', default: 5,
    zh: '定时任务两次运行之间最短隔多少分钟。能和机器人对话的人都能创建任务，每次运行都是一轮 agent，所以有个下限；更密的时间表在创建和修改时会被拒绝，已有的任务不受影响。最小 1。', en: 'The shortest time, in minutes, between two runs of a scheduled job. Anyone who may talk to the bot can create jobs and every run is an agent turn, hence a floor; a denser schedule is refused when a job is created or changed, and existing jobs are left as they are. Minimum 1.' }),
  item({ env: 'LARK_CRON_MAX_JOBS_PER_USER', field: 'cronMaxJobsPerUser', kind: 'int', min: 1, group: 'Scheduled jobs', default: 50,
    zh: '每个用户最多能创建的定时任务数。', en: 'Maximum scheduled jobs one user may create.' }),
];

/** Per-agent settings. `{ID}` is the agent id in upper case with `-` replaced by `_`. */
export const AGENT_CONFIG_ITEMS: readonly ConfigItem[] = [
  item({ env: 'LARK_AGENT_{ID}_ENABLED', field: 'enabled', kind: 'bool', group: 'Per agent', default: true,
    zh: '是否启用该 agent。', en: 'Whether this agent is enabled.' }),
  item({ env: 'LARK_AGENT_{ID}_COMMAND', field: 'command', kind: 'string', group: 'Per agent', nullable: true, default: null, defaultDisplay: '(adapter default)',
    zh: '该 agent 的命令名或路径。', en: 'Command name or path for this agent.' }),
  item({ env: 'LARK_AGENT_{ID}_MODEL', field: 'model', kind: 'string', group: 'Per agent', nullable: true, default: null, defaultDisplay: '(CLI default)',
    zh: '该 agent 的默认模型。', en: 'Default model for this agent.' }),
  item({ env: 'LARK_AGENT_{ID}_SUMMARY_MODEL', field: 'summaryModel', kind: 'string', group: 'Per agent', nullable: true, default: null, defaultDisplay: '(adapter default, else the default model)',
    zh: '该 agent 写记忆摘要、提炼画像时用的模型，一般填便宜的那个。可以写别名。不设时用适配自带的（没有就用默认模型）。对话和切换 agent 的交接总结不受影响。',
    en: 'Model this agent uses for memory summaries and profile distillation, usually its cheap one. Aliases work. Chat turns and handoff summaries are not affected.' }),
  item({ env: 'LARK_AGENT_{ID}_MODEL_ALIASES', field: 'modelAliases', kind: 'record', group: 'Per agent', default: () => ({}), defaultDisplay: '{}',
    zh: '模型别名表，JSON 对象，例如 {"neon":"gemini-4-neon-high"}。', en: 'Model alias map as a JSON object.' }),
  item({ env: 'LARK_AGENT_{ID}_SANDBOX', field: 'sandbox', kind: 'choice', choices: SANDBOX_LEVELS, group: 'Per agent', nullable: true, default: null, defaultDisplay: '(LARK_AGENT_SANDBOX)',
    zh: '该 agent 的权限档位，覆盖全局默认。', en: 'Permission tier for this agent, overriding the global default.' }),
  item({ env: 'LARK_AGENT_{ID}_INHERIT_USER_CONFIG', field: 'inheritUserConfig', kind: 'bool', group: 'Per agent', default: false,
    zh: '是否让该 agent 加载你的全局配置、hooks、插件和 MCP。', en: 'Let this agent load your global config, hooks, plugins and MCP servers.' }),
  item({ env: 'LARK_AGENT_{ID}_MAX_CONCURRENT', field: 'maxConcurrent', kind: 'int', min: 1, group: 'Per agent', nullable: true, default: null, defaultDisplay: '(LARK_AGENT_MAX_CONCURRENT)',
    zh: '该 agent 同时运行的进程数上限。', en: 'Maximum concurrent processes for this agent.' }),
];

export function agentEnvName(template: string, agentId: string): string {
  return template.replace('{ID}', agentId.toUpperCase().replace(/[^A-Z0-9]+/g, '_'));
}
