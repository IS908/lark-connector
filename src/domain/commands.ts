import { isSafeModelName } from './model-name.js';
/** In-chat control commands. They are handled by the channel core and never reach an agent. */
export type Command =
  | { kind: 'agent-show' }
  /** `message`: what the person wants to ask the new agent, given in the same line as the switch. */
  | { kind: 'agent-switch'; agentId: string; fresh: boolean; model?: string; message?: string }
  /** One question to one or several agents, each answering on its own; the conversation stays with its agent. */
  | { kind: 'ask'; targets: Array<{ agentId: string; model?: string }>; message: string }
  | { kind: 'model-show' }
  | { kind: 'model-set'; name: string }
  | { kind: 'model-reset' }
  | { kind: 'new' }
  /** The conversation goes on in a new session of the same agent that starts from a summary of it. */
  | { kind: 'compact' }
  | { kind: 'stop' }
  | { kind: 'help' }
  | { kind: 'access'; args: string[] }
  | { kind: 'flush' }
  | { kind: 'memory-show' }
  | { kind: 'forget'; hash: string; tier: 'public' | 'private'; promoteToRule: boolean }
  | { kind: 'invalid'; message: string };

export const SWITCH_USAGE = '切换 agent：/handoff <agent> 由当前 agent 总结后交接，带着上下文；/switch <agent> 不继承上下文。agent 后面可以直接跟要问的内容，也可以写成 <agent>:<模型> 同时指定模型。';

export const ASK_USAGE = '用法：/ask <agent> <要问的内容>。只问这一次，会话仍由当前的 agent 负责。可以一次问几个（/ask a,b 问题），也可以带模型（/ask a:模型 问题）。';
/** More than this many agents in one /ask is taken for a mistake. */
const MAX_ASK_TARGETS = 4;

/** "a,b:model question" → who is asked and what. */
function askTargets(rest: string, agentIds: readonly string[]): Command {
  // The names up to the first word that is not joined to them by a comma; spaces around the commas are fine.
  const list = /^[^\s,，]+(?:\s*[,，]\s*[^\s,，]+)*/.exec(rest)?.[0] ?? '';
  const message = rest.slice(list.length).trim();
  if (!list) return { kind: 'invalid', message: ASK_USAGE };
  const targets: Array<{ agentId: string; model?: string }> = [];
  for (const name of list.split(/\s*[,，]\s*/)) {
    const colon = firstColon(name);
    const typedId = colon < 0 ? name : name.slice(0, colon);
    const model = colon < 0 ? undefined : name.slice(colon + 1);
    if (!typedId || model === '') return { kind: 'invalid', message: ASK_USAGE };
    const agentId = agentIds.find((id) => id.toLowerCase() === typedId.toLowerCase());
    if (!agentId) return { kind: 'invalid', message: `没有叫 ${typedId.slice(0, 40)} 的 agent。可以问的有：${agentIds.join('、') || '（无）'}。` };
    if (targets.some((t) => t.agentId === agentId)) return { kind: 'invalid', message: `${agentId} 重复了。同一个 agent 一次只问一遍。` };
    // Said here rather than dropped later: a name that cannot be used would silently become the default model.
    if (model !== undefined && !isSafeModelName(model)) return { kind: 'invalid', message: `模型名 ${model.slice(0, 40)} 不能用：不能以 - 开头，不能有控制字符，最长 128 个字符。` };
    targets.push({ agentId, ...(model ? { model } : {}) });
  }
  if (targets.length > MAX_ASK_TARGETS) return { kind: 'invalid', message: `一次最多问 ${MAX_ASK_TARGETS} 个 agent。` };
  if (!message) return { kind: 'invalid', message: `/ask 后面还要写要问的内容。${ASK_USAGE}` };
  if (parseCommand(message, agentIds)) return { kind: 'invalid', message: '/ask 后面跟的是另一条指令，不是要问的内容。请分两条发。' };
  return { kind: 'ask', targets, message };
}

const BARE: Record<string, Command> = {
  '/new': { kind: 'new' }, '/compact': { kind: 'compact' }, '/stop': { kind: 'stop' }, '/help': { kind: 'help' }, '/flush': { kind: 'flush' }, '/memory': { kind: 'memory-show' },
};

/**
 * Returns the command a message carries, or null when the message is ordinary text.
 * Only an exact known command word counts; `/newspaper` or `/new thing` are ordinary text.
 */
/**
 * Splits "agent[:model] rest of the line" into the agent, the model and the message, keeping the
 * message's own line breaks. Only the first colon separates: a model name may contain more.
 */
function switchTarget(rest: string, fresh: boolean, agentIds: readonly string[]): Command {
  const token = rest.split(/\s+/, 1)[0] ?? '';
  const colon = firstColon(token);
  const typedId = colon < 0 ? token : token.slice(0, colon);
  const model = colon < 0 ? undefined : token.slice(colon + 1);
  if (!typedId || typedId.startsWith('-') || model === '') return { kind: 'invalid', message: SWITCH_USAGE };
  // Typed in another case, it still means that agent: the id is spelled as the connector knows it.
  const agentId = agentIds.find((id) => id.toLowerCase() === typedId.toLowerCase()) ?? typedId;
  const message = rest.slice(token.length).trim();
  // "/switch b /stop" would hand "/stop" to the agent as a question. A command is never a message.
  if (message && parseCommand(message, agentIds)) {
    return { kind: 'invalid', message: '切换后面跟的是另一条指令，不是要问的内容。请分两条发：先切换，再发那条指令。' };
  }
  return { kind: 'agent-switch', agentId, fresh, ...(model ? { model } : {}), ...(message ? { message } : {}) };
}

/** Where the agent ends and the model begins: the first colon, typed in either width. */
function firstColon(token: string): number {
  const hits = [token.indexOf(':'), token.indexOf('：')].filter((i) => i >= 0);
  return hits.length ? Math.min(...hits) : -1;
}

/**
 * `agentIds`: the agents of this connector. Each id is itself a command, the short form of a
 * handoff: "/<agent> question" switches to that agent with a handoff and asks it the question.
 */
export function parseCommand(text: string, agentIds: readonly string[] = []): Command | null {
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
  if (word === '/handoff' || word === '/switch') return switchTarget(rest, word === '/switch', agentIds);

  if (word === '/ask') return askTargets(rest, agentIds);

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

  // An agent's id as the command word, optionally with a model: "/<agent>[:<model>] question".
  // Only with the slash: an ordinary sentence may begin with an agent's name.
  const rawWord = space < 0 ? body : body.slice(0, space);
  const colon = firstColon(rawWord);
  const idPart = (colon < 0 ? rawWord : rawWord.slice(0, colon)).toLowerCase();
  const named = agentIds.find((id) => `/${id.toLowerCase()}` === idPart);
  if (named) return switchTarget(`${named}${colon < 0 ? '' : rawWord.slice(colon)}${rest ? ` ${rest}` : ''}`, false, agentIds);

  return null;
}
