import { redactCredentialMaterial } from '../infra/memory/credential-material.js';

/** A step's detail is one line of at most this many characters. */
const MAX_CHARS = 120;
/**
 * Only this much of a detail is looked at. Nothing past it could be shown anyway, and the patterns
 * below are run on text an agent chose: on a long enough input some of them would take seconds.
 */
const MAX_INPUT_CHARS = 600;

/** A value as a shell writes it: $'…', "…", '…', or a bare word. */
const VALUE = String.raw`(?:\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s;|&"']+)`;
/** Names that say their value is a secret, as part of a longer name. */
const SECRET_WORD = 'token|secret|password|passwd|pwd|credentials?|api_?key|apikey|key';

const RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // A webhook address is the credential: its last part is taken out.
  [/(\/open-apis\/bot\/v2\/hook\/)[A-Za-z0-9-]+/g, '$1***'],
  [/(hooks\.slack\.com\/services\/)[A-Za-z0-9/_-]+/g, '$1***'],
  // An address: who signs in is left out, what is asked of it is marked as left out, where it leads is kept.
  [/\b([a-z][a-z0-9+.-]*:\/\/)[A-Za-z0-9._~%!*+-]+(?::[A-Za-z0-9._~%!*+-]*)?@/gi, '$1'],
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#"'<>|;()]+)[?#](?:(?!&&)[^\s"'<>|;()])*/gi, '$1?…'],
  // NAME=value, where the name says it is a secret: GITHUB_TOKEN=…, db_password=…, MY_KEY=….
  [new RegExp(String.raw`(?<![A-Za-z0-9_])([A-Za-z0-9_]*?(?:${SECRET_WORD})[A-Za-z0-9_]*)=${VALUE}`, 'gi'), '$1=***'],
  // "name": "value" and name: value, as in JSON and YAML.
  [new RegExp(String.raw`(["']?\b[A-Za-z0-9_-]*(?:token|secret|password|passwd|credentials?|api[_-]?key)[A-Za-z0-9_-]*["']?\s*:\s*)${VALUE}`, 'gi'), '$1***'],
  // Headers that carry a credential, up to the end of the quoted string they stand in.
  [/\b((?:proxy-)?authorization|private-token|x-[a-z0-9-]*(?:token|key|secret|auth)[a-z0-9-]*|api-key|(?:set-)?cookie)(\s*[:=]\s*)[^"'\n]+/gi, '$1$2***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, '$1 ***'],
  // --password x, --token=x, --api-key "x": an option named like a secret, at the start of a word.
  [new RegExp(String.raw`(^|\s)(--?(?:[a-z0-9]+-)*(?:password|passwd|pass|pwd|secret|token|auth|credentials?|api-?key|secret-key|access-key|private-key)(?:-[a-z0-9]+)*)(=|\s+)${VALUE}`, 'gi'), '$1$2$3***'],
  // -u user:password
  [new RegExp(String.raw`(^|\s)(-u|--user)(=|\s+)[^\s:"']+:${VALUE}`, 'g'), '$1$2$3***'],
  // Tokens known by their shape.
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '***'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|AIza[A-Za-z0-9_-]{30,}|sk-[A-Za-z0-9_-]{20,})/g, '***'],
];

/** Short options that take a password, for the tools that have one. */
const TOOL_RULES: ReadonlyArray<readonly [RegExp, RegExp, string]> = [
  [/\b(?:mysql|mysqldump|mysqladmin|mariadb)\b/, /(^|\s)-p[^\s;|&]+/g, '$1-p***'],
  [/\bsshpass\b|\bdocker\s+login\b/, new RegExp(String.raw`(^|\s)-p\s+${VALUE}`, 'g'), '$1-p ***'],
  [/\bredis-cli\b/, new RegExp(String.raw`(^|\s)-a\s+${VALUE}`, 'g'), '$1-a ***'],
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** At most `max` characters, never half of one. */
function clip(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/**
 * What is shown of a step's detail (see `toolDetail`): one short line, with anything that looks like
 * a secret taken out and the home directory shortened. Empty when nothing is left to show.
 *
 * Secrets are recognised by how they are written. One written some other way stays in: this is why
 * a detail is shown only where the person who asked is the only reader.
 */
export function displayStepDetail(detail: string, opts: { home?: string }): string {
  let text = [...detail].slice(0, MAX_INPUT_CHARS).join('').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  // What follows the header of a private key is the key.
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text)) return '***';
  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);
  for (const [tool, pattern, replacement] of TOOL_RULES) if (tool.test(text)) text = text.replace(pattern, replacement);
  text = redactCredentialMaterial(text);
  const home = opts.home?.replace(/\/+$/, '');
  // Only where a path starts with it: not inside a longer path, not a sibling whose name begins the same.
  if (home) text = text.replace(new RegExp(`(?<![A-Za-z0-9._/-])${escapeRegExp(home)}(?![A-Za-z0-9._-])`, 'g'), '~');
  // Shown inside a line of plain text; a backtick is the one thing that reads as something else there.
  text = text.replace(/`/g, "'");
  return clip(text, MAX_CHARS);
}

/** Tools whose first argument says what they do: shown as "git status", not just "git". */
const SUBCOMMAND_TOOLS = new Set([
  'git', 'gh', 'npm', 'pnpm', 'yarn', 'npx', 'bun', 'deno', 'cargo', 'go', 'pip', 'pip3', 'uv', 'brew', 'apt', 'apt-get',
  'make', 'docker', 'kubectl', 'helm', 'terraform', 'systemctl', 'launchctl', 'lark-cli',
]);
/** Words that stand in front of the program they run. */
const PREFIX_WORDS = new Set(['sudo', 'env', 'time', 'nohup', 'exec', 'command', 'nice', 'then', 'do', 'else', 'if', 'while', '!']);
/** Shell built-ins that say nothing about what is done. */
const SILENT_WORDS = new Set(['cd', 'export', 'set', 'unset', 'source', '.', 'true', ':', 'pushd', 'popd', 'for', 'done', 'fi', 'case', 'esac', 'function', 'until', 'select']);
const MAX_BRIEF_INPUT_CHARS = 2000;
const MAX_PROGRAMS = 4;
/** Stands where something quoted or substituted was. Not a character a program name can have. */
const HIDDEN = '§';

/**
 * Which programs a shell command runs, and nothing they are run on: "npm test, git status".
 * For where everybody reads along. Arguments, paths, addresses, variables and whatever stands in
 * quotes are left out as a whole, so there is nothing in them to recognise or to miss. Empty when
 * no program name can be told.
 */
export function commandBrief(command: string): string {
  let text = command.slice(0, MAX_BRIEF_INPUT_CHARS);
  // What is quoted or substituted is data, however much it looks like a command.
  text = text
    .replace(/\$'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|'[^']*'|`[^`]*`/g, HIDDEN);
  for (let i = 0; i < 3; i++) text = text.replace(/\$\([^()]*\)/g, HIDDEN);
  // A quote that is opened and never closed, or a here-document: what follows is data too.
  text = text.replace(/["'`][\s\S]*$|<<[\s\S]*$/, HIDDEN);

  const programs: string[] = [];
  for (const segment of text.split(/\|\||&&|[;|&\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < words.length) {
      const word = words[i]!;
      const afterPrefix = i > 0 && PREFIX_WORDS.has(words[i - 1]!) && word.startsWith('-');
      if (PREFIX_WORDS.has(word) || afterPrefix || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) i++;
      else break;
    }
    const first = words[i];
    if (!first) continue;
    const program = first.slice(first.lastIndexOf('/') + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{0,29}$/.test(program) || SILENT_WORDS.has(program)) continue;
    const next = words[i + 1];
    const shown = SUBCOMMAND_TOOLS.has(program) && next && /^[a-z][a-z0-9-]{0,19}$/.test(next) ? `${program} ${next}` : program;
    if (programs.at(-1) !== shown) programs.push(shown);
  }
  return programs.length > MAX_PROGRAMS ? `${programs.slice(0, MAX_PROGRAMS).join(', ')}, …` : programs.join(', ');
}
