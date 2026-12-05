import fs from 'node:fs/promises';

const MAX_RULES_BYTES = 64 * 1024;

/** The operator's rules for every agent session, or null when there is no rules file or it cannot be read. */
export async function readOperatorRules(rulesFile: string | null): Promise<string | null> {
  if (!rulesFile) return null;
  try {
    const text = await fs.readFile(rulesFile, 'utf8');
    return text.length > MAX_RULES_BYTES ? text.slice(0, MAX_RULES_BYTES) : text;
  } catch {
    return null;
  }
}
