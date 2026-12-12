/**
 * One field of a tool call's input, chosen for display in a progress message: the command that is
 * run, what is searched for, the file that is touched, the address that is fetched.
 *
 * Never the input as a whole: a write carries a file's content, an edit both versions of a passage.
 * What is picked here is still shown to people only after the channel core has taken out anything
 * that looks like a secret.
 */

/** Field names by what they hold, most telling first. Compared in lower case without `_` and `-`. */
const FIELDS: readonly (readonly string[])[] = [
  ['command', 'cmd', 'commandline'],
  ['pattern', 'query', 'searchquery'],
  ['filepath', 'path', 'absolutepath', 'targetfile', 'notebookpath'],
  ['url'],
  ['description'],
];
const MAX_CHARS = 500;

/**
 * One line of at most MAX_CHARS characters, cut between words: the word the cut falls in is dropped
 * as a whole, so that what is later looked at for secrets never ends in half of one.
 */
export function clipDetail(text: string): string | undefined {
  // Only the beginning is looked at: an agent chooses how long its command is.
  const line = text.slice(0, MAX_CHARS * 8).replace(/\s+/g, ' ').trim();
  if (line.length <= MAX_CHARS) return line || undefined;
  const head = line.slice(0, MAX_CHARS - 1);
  const lastSpace = head.lastIndexOf(' ');
  return `${lastSpace > 0 ? head.slice(0, lastSpace) : ''} …`.trimStart();
}

function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return clipDetail(value);
  if (Array.isArray(value) && value.length > 0 && value.every((part) => typeof part === 'string')) return clipDetail(value.join(' '));
  return undefined;
}

export function toolDetail(input: unknown): string | undefined {
  return describeToolInput(input)?.detail;
}

/** The fields to spread into a tool event for an input: the detail, and that it is a command when it is one. */
export function detailFields(input: unknown): { detail?: string; detailKind?: 'command' } {
  const described = describeToolInput(input);
  if (!described) return {};
  return { detail: described.detail, ...(described.isCommand ? { detailKind: 'command' as const } : {}) };
}

/** The detail of a tool call's input, and whether it is a shell command (the first kind of field). */
export function describeToolInput(input: unknown): { detail: string; isCommand: boolean } | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const byName = new Map<string, unknown>();
  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    const name = key.toLowerCase().replace(/[_-]/g, '');
    if (!byName.has(name)) byName.set(name, value);
  }
  for (const names of FIELDS) {
    for (const name of names) {
      const text = asText(byName.get(name));
      if (text) return { detail: text, isCommand: names === FIELDS[0] };
    }
  }
  return undefined;
}
