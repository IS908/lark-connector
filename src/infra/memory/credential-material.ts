/**
 * What counts as credential material: text that is kept out of stored memory, out of what is written to
 * disk of a conversation, and out of what is shown or passed on of one.
 *
 * Reads no configuration and has no state, so it can be used anywhere. The first six classes are the
 * reference project's (src/privacy-rules.ts); the rest were added for this project.
 */

const CREDENTIAL_MATERIAL_REGEX: { name: string; regex: RegExp }[] = [
  {
    name: 'private-key',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  },
  {
    name: 'authorization-header',
    regex: /\b(?:proxy-)?authorization\s*[:=]\s*(?:bearer|basic)\s+[^\s"'`]{8,}/i,
  },
  {
    name: 'secret-assignment',
    regex: /\b(?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|passwd|pwd|secret)\s*[:=]\s*["']?[^\s"'`]{8,}/i,
  },
  {
    name: 'provider-token',
    regex: /\b(?:sk|pk|api|token|secret)[-_][a-z0-9]{16,}\b|\bgh[pousr]_[a-z0-9]{20,}\b/i,
  },
  {
    name: 'aws-access-key',
    regex: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  },
  // The classes below were added for lark-connector. Their values are ASCII without spaces: a secret
  // looks like that, and a sentence that merely talks about a password does not.
  {
    // "app_secret: …", "client-secret = …", "DB_PASSWORD=…", "LARK_APP_SECRET=…", and the same inside JSON.
    name: 'named-secret',
    regex: /(?<![a-z0-9])(?:[a-z0-9]+[_-])*(?:secret|password|passwd|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key)(?:[_-][a-z0-9]+)*["']?\s*[:=]\s*["']?[\x21\x23-\x26\x28-\x5f\x61-\x7e]{8,}/i,
  },
  {
    // "密码是 …", "口令为 …", "密钥：…"
    name: 'secret-in-chinese',
    regex: /(?:密码|口令|密钥|秘钥)\s*(?:是|为|[:：=])\s*["'“‘]?[\x21\x23-\x26\x28-\x5f\x61-\x7e]{6,}/,
  },
  {
    // Keys that carry dashes inside, which the provider-token class above stops at: sk-ant-…, sk-proj-….
    name: 'provider-key',
    regex: /(?<![a-z0-9])sk-(?:[a-z0-9]+-)+[a-z0-9_]{12,}/i,
  },
  {
    // scheme://user:password@host
    name: 'url-credentials',
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@[a-z0-9.-]+/i,
  },
  {
    name: 'cookie-header',
    regex: /\b(?:set-)?cookie\s*:\s*[^\s=;]+=[^\s;]{8,}/i,
  },
  {
    name: 'account-identifier',
    regex: /\b(?:account[_ -]?(?:id|number|no)|(?:tenant|user|client|open|union|app)[_-]?id)\s*[:=]\s*["']?[a-z0-9][a-z0-9_-]{7,}/i,
  },
];

/**
 * The same text with every piece of credential material replaced by `***`. A private key takes the
 * whole text with it: what follows its header is the key.
 */
export function redactCredentialMaterial(content: string): string {
  let text = content;
  for (const { name, regex } of CREDENTIAL_MATERIAL_REGEX) {
    if (name === 'private-key') {
      if (regex.test(text)) return '***';
      continue;
    }
    text = text.replace(new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`), '***');
  }
  return text;
}

/** Return deterministic credential classes without retaining matched values. */
export function detectCredentialMaterial(content: string): string[] {
  return CREDENTIAL_MATERIAL_REGEX
    .filter(({ regex }) => regex.test(content))
    .map(({ name }) => name);
}

export function filterCredentialMaterial(content: string): {
  content: string;
  blockedClasses: string[];
} {
  const blockedClasses = detectCredentialMaterial(content);
  if (blockedClasses.length === 0) return { content, blockedClasses };
  if (blockedClasses.includes('private-key')) return { content: '', blockedClasses };

  return {
    content: content
      .split('\n')
      .filter((line) => detectCredentialMaterial(line).length === 0)
      .join('\n'),
    blockedClasses,
  };
}
