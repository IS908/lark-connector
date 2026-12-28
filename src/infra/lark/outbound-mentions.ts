// Ported from codex-lark-plugin v2.22.0: src/outbound-mentions.ts
import type { LarkChatMember, LarkTransport } from './lark-transport-contracts.js';
import { logSafeError } from './safe-log.js';

export interface RenderedOutboundMentions {
  text: string;
  cardMarkdown: string;
  resolvedCount: number;
}

interface ResolvableMember {
  id: string;
  name: string;
}

interface ProtectedRange {
  start: number;
  end: number;
}

const OPEN_ID_PATTERN = /^ou_[A-Za-z0-9_-]+$/;
const MENTION_START_BOUNDARIES = '([{"\'`“‘，。！？；：、';
const MENTION_END_BOUNDARIES = ')]}"\'`”’,.!?;:，。！？；：、';

export async function resolveOutboundMentions(
  transport: LarkTransport,
  chatId: string,
  source: string,
): Promise<RenderedOutboundMentions> {
  const unchanged = unchangedResult(source);
  if (!hasMentionCandidate(source)) return unchanged;

  try {
    const members = await transport.getChatMembers(chatId);
    return renderOutboundMentions(source, members);
  } catch (error) {
    logSafeError('[outbound-mentions] Chat roster lookup failed; preserving visible text:', error);
    return unchanged;
  }
}

export function renderOutboundMentions(
  source: string,
  members: readonly LarkChatMember[],
): RenderedOutboundMentions {
  if (!hasMentionCandidate(source)) return unchangedResult(source);

  const candidates = uniqueMembersByName(members);
  if (candidates.size === 0) return unchangedResult(source);
  const protectedRanges = markdownCodeRanges(source);
  let rangeIndex = 0;
  let text = '';
  let cardMarkdown = '';
  let cursor = 0;
  let resolvedCount = 0;

  for (let at = source.indexOf('@'); at >= 0; at = source.indexOf('@', at + 1)) {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex].end <= at) {
      rangeIndex++;
    }
    if (
      isProtected(at, protectedRanges[rangeIndex])
      || !isMentionStart(source, at)
    ) {
      continue;
    }

    const match = findMemberMatch(source, at + 1, candidates);
    if (!match) continue;

    const prefix = source.slice(cursor, at);
    text += prefix + textMention(match);
    cardMarkdown += prefix + cardMention(match);
    cursor = at + 1 + match.name.length;
    at = cursor - 1;
    resolvedCount++;
  }

  if (resolvedCount === 0) return unchangedResult(source);
  const suffix = source.slice(cursor);
  return {
    text: text + suffix,
    cardMarkdown: cardMarkdown + suffix,
    resolvedCount,
  };
}

function unchangedResult(source: string): RenderedOutboundMentions {
  return { text: source, cardMarkdown: source, resolvedCount: 0 };
}

function hasMentionCandidate(source: string): boolean {
  const protectedRanges = markdownCodeRanges(source);
  let rangeIndex = 0;
  for (let at = source.indexOf('@'); at >= 0; at = source.indexOf('@', at + 1)) {
    while (rangeIndex < protectedRanges.length && protectedRanges[rangeIndex].end <= at) {
      rangeIndex++;
    }
    if (!isProtected(at, protectedRanges[rangeIndex]) && isMentionStart(source, at)) return true;
  }
  return false;
}

function isMentionStart(source: string, at: number): boolean {
  return at === 0 || /\s/u.test(source[at - 1]) || MENTION_START_BOUNDARIES.includes(source[at - 1]);
}

function isMentionEnd(source: string, end: number): boolean {
  return end >= source.length || /\s/u.test(source[end]) || MENTION_END_BOUNDARIES.includes(source[end]);
}

function uniqueMembersByName(members: readonly LarkChatMember[]): Map<string, ResolvableMember | null> {
  const byName = new Map<string, ResolvableMember | null>();
  for (const member of members) {
    const name = member.name?.trim();
    if (!name) continue;
    const candidate = OPEN_ID_PATTERN.test(member.id) && (!member.idType || member.idType === 'open_id')
      ? { id: member.id, name }
      : null;

    const existing = byName.get(name);
    if (!byName.has(name)) {
      byName.set(name, candidate);
    } else if (!existing || !candidate || existing.id !== candidate.id) {
      byName.set(name, null);
    }
  }
  return byName;
}

function findMemberMatch(
  source: string,
  start: number,
  candidates: ReadonlyMap<string, ResolvableMember | null>,
): ResolvableMember | undefined {
  let best: ResolvableMember | undefined;
  for (const [name, member] of candidates) {
    if (!member || (best && name.length <= best.name.length)) continue;
    if (!source.startsWith(name, start)) continue;
    if (!isMentionEnd(source, start + name.length)) continue;
    best = member;
  }
  return best;
}

function textMention(member: ResolvableMember): string {
  return `<at user_id="${member.id}">${escapeAtName(member.name)}</at>`;
}

function cardMention(member: ResolvableMember): string {
  return `<at id=${member.id}></at>`;
}

function escapeAtName(name: string): string {
  return name.replace(/[<>\"]/g, '');
}

function isProtected(index: number, range: ProtectedRange | undefined): boolean {
  return range !== undefined && range.start <= index && index < range.end;
}

function markdownCodeRanges(source: string): ProtectedRange[] {
  const ranges: ProtectedRange[] = [];
  let offset = 0;
  let fence: { marker: '`' | '~'; length: number; start: number } | undefined;

  for (const line of source.split(/(?<=\n)/)) {
    const lineEnd = offset + line.length;
    const withoutNewline = line.replace(/\r?\n$/, '');
    const marker = withoutNewline.match(/^\s*(`{3,}|~{3,})/);

    if (fence) {
      const closing = withoutNewline.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length) {
        ranges.push({ start: fence.start, end: lineEnd });
        fence = undefined;
      }
      offset = lineEnd;
      continue;
    }

    if (marker) {
      fence = {
        marker: marker[1][0] as '`' | '~',
        length: marker[1].length,
        start: offset,
      };
      offset = lineEnd;
      continue;
    }

    if (/^(?: {4}|\t)/.test(withoutNewline)) {
      ranges.push({ start: offset, end: lineEnd });
    } else {
      appendInlineCodeRanges(withoutNewline, offset, ranges);
    }
    offset = lineEnd;
  }

  if (fence) ranges.push({ start: fence.start, end: source.length });
  return ranges;
}

function appendInlineCodeRanges(line: string, offset: number, ranges: ProtectedRange[]): void {
  let cursor = 0;
  while (cursor < line.length) {
    const start = line.indexOf('`', cursor);
    if (start < 0) return;
    let runLength = 1;
    while (line[start + runLength] === '`') runLength++;
    const marker = '`'.repeat(runLength);
    const end = line.indexOf(marker, start + runLength);
    if (end < 0) {
      ranges.push({ start: offset + start, end: offset + line.length });
      return;
    }
    ranges.push({ start: offset + start, end: offset + end + runLength });
    cursor = end + runLength;
  }
}

// Added for lark-connector: everything below.
// Any at tag, with what stands inside it. Which of them means everyone is told from its attributes, so that
// the order of the attributes, further attributes and a list of ids make no difference.
const AT_TAG = /<at\b([^<>]*?)\/?>(?:([^<]*)<\/at\s*>)?/gi;
// In a JSON text the quotes around a value are escaped, hence the optional backslashes.
const ATTRIBUTE = /([\w-]+)\s*=\s*(?:\\?"([^"\\]*)\\?"|\\?'([^'\\]*)\\?'|([^\s"'\\>]+))/g;
/** The attributes that say who is mentioned; a display name of "all" mentions nobody. */
const WHO = /^(user_id|open_id|union_id|id|ids|email)$/i;

function mentionsEveryone(attributes: string): boolean {
  for (const match of attributes.matchAll(ATTRIBUTE)) {
    if (!WHO.test(match[1] ?? '')) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? '';
    if (value.split(',').some((id) => id.trim().toLowerCase() === 'all')) return true;
  }
  return false;
}

/**
 * What is about to be sent, with every mention of everyone in the chat turned into plain words. The text
 * an agent writes is not the connector's own: an agent that was talked into it, or that quotes what it
 * read, must not be able to notify a whole group. Takes a text, or anything that holds texts (a card).
 */
export function withoutMentionAll<T>(value: T, depth = 0): T {
  if (typeof value === 'string') {
    if (!/<at\b/i.test(value)) return value;
    return value.replace(AT_TAG, (tag: string, attributes: string, inner: string | undefined) => (
      mentionsEveryone(attributes) ? `@${(inner ?? '').replace(/^@/, '').trim() || '所有人'}` : tag
    )) as T;
  }
  if (!value || typeof value !== 'object' || depth > 32) return value;
  if (Array.isArray(value)) return value.map((item) => withoutMentionAll(item, depth + 1)) as T;
  // Only plain data is taken apart: a buffer, a date or an instance of a class is not a holder of texts to send.
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, withoutMentionAll(held, depth + 1)])) as T;
}

