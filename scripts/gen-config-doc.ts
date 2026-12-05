// Generates docs/configuration.md from src/config-schema.ts. Secrets never get a default.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_CONFIG_ITEMS, GLOBAL_CONFIG_ITEMS, type ConfigItem } from '../src/config-schema.js';
import { BUILTIN_AGENT_IDS } from '../src/infra/agents/ids.js';

const GROUP_TITLES: Record<string, string> = {
  Credentials: '凭据和身份',
  Agents: 'Agent',
  Messaging: '消息',
  Reliability: '可靠性',
  'Quoted context': '引用内容',
  'Resource governance': '资源和缓存',
  Memory: '记忆',
  'Scheduled jobs': '定时任务',
};

const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/\n/g, ' ');

function defaultOf(item: ConfigItem): string {
  if (item.required) return '必填';
  if (item.sensitive) return '';
  if (item.defaultDisplay !== undefined) return cell(item.defaultDisplay);
  if (typeof item.default === 'function') return '（按其他配置计算）';
  if (item.default === undefined || item.default === null || item.default === '') return '';
  return `\`${cell(String(item.default))}\``;
}

function row(item: ConfigItem, envName: string): string {
  const choices = item.choices ? ` 可选值：${item.choices.map((c) => `\`${c}\``).join('、')}。` : '';
  return `| \`${envName}\` | ${defaultOf(item)} | ${cell(item.zh)}${choices} |`;
}

export function renderConfigDoc(): string {
  const out: string[] = [
    '# 配置说明',
    '',
    '> 本文件由 `scripts/gen-config-doc.ts` 从 `src/config-schema.ts` 生成，不要手改。修改配置项后运行 `npm run gen:docs`。',
    '',
    '配置写在 `<数据目录>/.env`（默认 `~/.lark-connector/.env`），也可以用同名环境变量。环境变量优先于 `.env`。',
    '数据目录用环境变量 `LARK_CONNECTOR_HOME` 指定。启动时配置有误会直接报出变量名并退出，不会打印变量的值。',
    '',
  ];
  let group = '';
  for (const item of GLOBAL_CONFIG_ITEMS) {
    if (item.group !== group) {
      group = item.group;
      out.push(`## ${GROUP_TITLES[group] ?? group}`, '', '| 变量 | 默认值 | 说明 |', '|---|---|---|');
    }
    out.push(row(item, item.env));
    const next = GLOBAL_CONFIG_ITEMS[GLOBAL_CONFIG_ITEMS.indexOf(item) + 1];
    if (!next || next.group !== group) out.push('');
  }
  out.push(
    '## 按 agent 配置', '',
    `\`<ID>\` 是大写的 agent id：${BUILTIN_AGENT_IDS.map((id) => `\`${id.toUpperCase()}\``).join('、')}。没有单独配置时使用上面的全局值。`, '',
    '| 变量 | 默认值 | 说明 |', '|---|---|---|',
    ...AGENT_CONFIG_ITEMS.map((item) => row(item, item.env.replace('{ID}', '<ID>'))), '',
  );
  return out.join('\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const target = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'configuration.md');
  fs.writeFileSync(target, renderConfigDoc());
  console.error(`wrote ${target}`);
}
