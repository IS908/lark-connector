/** Longest model name accepted from a user or from configuration. */
export const MAX_MODEL_NAME_LENGTH = 128;

/**
 * A model name ends up as one command-line argument of an agent CLI. It is never passed through a
 * shell, but a name that starts with "-" could be read as an option by that CLI's own parser, and
 * control characters have no business in a model name.
 */
export function isSafeModelName(name: string): boolean {
  return name.length > 0 && name.length <= MAX_MODEL_NAME_LENGTH && !name.startsWith('-') && !/[\u0000-\u001f\u007f]/.test(name);
}
