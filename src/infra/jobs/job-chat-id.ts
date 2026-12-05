// Ported from codex-lark-plugin v2.22.0: src/prompts.ts
// Only assertSafeChatId is ported. The reference refused control characters;
// here a chat id must also have the shape of a Feishu chat id.

const CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]{4,128}$/;

export function assertSafeChatId(value: string): string {
  if (typeof value !== 'string' || /[\x00-\x1F\x7F]/.test(value)) {
    throw new Error('chat_id must not contain control characters.');
  }
  if (!CHAT_ID_PATTERN.test(value)) {
    throw new Error('chat_id must be "oc_" followed by 4 to 128 letters, digits, "_" or "-".');
  }
  return value;
}
