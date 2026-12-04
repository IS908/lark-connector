// Generates .env.example from src/config-schema.ts. Secrets are always left empty.
import fs from 'node:fs';
import path from 'node:path';
import { AGENT_CONFIG_ITEMS, GLOBAL_CONFIG_ITEMS, agentEnvName, type ConfigItem } from '../src/config-schema.js';
import { BUILTIN_AGENT_IDS } from '../src/infra/agents/ids.js';

function display(item: ConfigItem): string {
  if (item.defaultDisplay !== undefined) return item.defaultDisplay;
  if (typeof item.default === 'function') return '(computed)';
  return item.default === undefined || item.default === null ? '' : String(item.default);
}

export function renderEnvExample(): string {
  const out: string[] = ['# lark-connector configuration. Generated from src/config-schema.ts — do not edit by hand.',
    '# Copy to <LARK_CONNECTOR_HOME>/.env (default ~/.lark-connector/.env) and fill in the credentials.', ''];
  let group = '';
  const emit = (item: ConfigItem, envName: string): void => {
    out.push(`# ${item.zh}`);
    if (item.choices) out.push(`# 可选值: ${item.choices.join(' | ')}`);
    const def = display(item);
    out.push(item.required ? `${envName}=` : `# ${envName}=${item.sensitive ? '' : def}`, '');
  };
  for (const item of GLOBAL_CONFIG_ITEMS) {
    if (item.group !== group) { group = item.group; out.push(`# ===== ${group} =====`, ''); }
    emit(item, item.env);
  }
  for (const id of BUILTIN_AGENT_IDS) {
    out.push(`# ===== Agent: ${id} =====`, '');
    for (const item of AGENT_CONFIG_ITEMS) emit(item, agentEnvName(item.env, id));
  }
  return out.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const target = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '.env.example');
  fs.writeFileSync(target, renderEnvExample());
  console.error(`wrote ${target}`);
}
