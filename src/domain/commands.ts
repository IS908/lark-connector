/** In-chat control commands. They are handled by the channel core and never reach an agent. */
export type Command =
  | { kind: 'agent-show' }
  | { kind: 'agent-switch'; agentId: string; fresh: boolean }
  | { kind: 'model-show' }
  | { kind: 'model-set'; name: string }
  | { kind: 'model-reset' }
  | { kind: 'new' }
  | { kind: 'stop' }
  | { kind: 'help' }
  | { kind: 'access'; args: string[] }
  | { kind: 'flush' }
  | { kind: 'memory-show' }
  | { kind: 'forget'; hash: string; tier: 'public' | 'private'; promoteToRule: boolean }
  | { kind: 'invalid'; message: string };

export const SWITCH_USAGE = '切换 agent：/handoff <agent> 由当前 agent 总结后交接，带着上下文；/switch <agent> 不继承上下文。两个指令后面都只跟一个 agent 的 id。';

const BARE: Record<string, Command> = {
  '/new': { kind: 'new' }, '/stop': { kind: 'stop' }, '/help': { kind: 'help' }, '/flush': { kind: 'flush' }, '/memory': { kind: 'memory-show' },
};

/**
 * Returns the command a message carries, or null when the message is ordinary text.
 * Only an exact known command word counts; `/newspaper` or `/new thing` are ordinary text.
 */
export function parseCommand(text: string): Command | null {
  // In a group the message may start with the bot's @mention placeholder.
  const body = text.replace(/^(\s*@\S+\s+)+/, '').trim();
  if (!body.startsWith('/')) return null;
  const space = body.search(/\s/);
  const word = (space < 0 ? body : body.slice(0, space)).toLowerCase();
  const rest = space < 0 ? '' : body.slice(space).trim();

  // "/stop please" must not be queued for the agent behind the very turn the user wants stopped.
  if (word === '/stop' && rest) return { kind: 'invalid', message: '要终止当前任务，请只发送 /stop，后面不要带其他内容。' };
  if (word in BARE) return rest ? null : BARE[word];

  // Whether a switch carries the context over is said by the command itself, never by a flag or a default.
  if (word === '/handoff' || word === '/switch') {
    const tokens = rest ? rest.split(/\s+/) : [];
    if (tokens.length !== 1 || tokens[0].startsWith('-')) return { kind: 'invalid', message: SWITCH_USAGE };
    return { kind: 'agent-switch', agentId: tokens[0], fresh: word === '/switch' };
  }

  if (word === '/agent') {
    if (!rest) return { kind: 'agent-show' };
    // It used to switch. Now it only shows; say which command to send instead, with the agent filled in when it is clear.
    const tokens = rest.split(/\s+/).filter((t) => !t.startsWith('-'));
    const hint = tokens.length === 1 && /^[A-Za-z0-9_-]+$/.test(tokens[0])
      ? `要切换到 ${tokens[0]}，请发 /handoff ${tokens[0]}（带着上下文交接）或 /switch ${tokens[0]}（不继承上下文）。`
      : SWITCH_USAGE;
    return { kind: 'invalid', message: `/agent 只用来查看。${hint}` };
  }

  if (word === '/model') {
    if (!rest) return { kind: 'model-show' };
    if (rest.toLowerCase() === 'reset') return { kind: 'model-reset' };
    return { kind: 'model-set', name: rest };
  }

  if (word === '/access') return { kind: 'access', args: rest ? rest.split(/\s+/) : [] };

  if (word === '/forget') {
    const usage = '用法：/forget <编号>，编号是 /memory 里每行前面的 8 位字符；加 --private 删除私密层的一行，加 --rule 同时把这句话加入隐私规则。';
    const tokens = rest ? rest.split(/\s+/) : [];
    const flags = tokens.filter((t) => t.startsWith('--'));
    const ids = tokens.filter((t) => !t.startsWith('--'));
    if (ids.length !== 1 || !/^[0-9a-f]{8}$/i.test(ids[0]) || flags.some((f) => f !== '--private' && f !== '--rule')) {
      return { kind: 'invalid', message: usage };
    }
    return { kind: 'forget', hash: ids[0].toLowerCase(), tier: flags.includes('--private') ? 'private' : 'public', promoteToRule: flags.includes('--rule') };
  }

  return null;
}
