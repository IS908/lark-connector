import fs from 'node:fs/promises';
import path from 'node:path';
import type { ChatDefault } from '../../domain/session.js';

/**
 * Owner-edited per-chat defaults: `{ "version": 1, "chats": { "<chat_id>": { "agent"?, "model"?, "cwd"? } } }`.
 * A missing file means "no defaults". A file that exists but is wrong is a startup error naming the file.
 */
export class ChatDefaultsStore {
  private chats = new Map<string, ChatDefault>();

  constructor(private readonly filePath: string) {}

  async load(): Promise<void> {
    let text: string;
    try {
      text = await fs.readFile(this.filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        this.chats = new Map();
        return;
      }
      throw new Error(`Cannot read ${this.filePath}: ${(err as Error).message}`);
    }

    const bad = (why: string): never => {
      throw new Error(`Invalid ${this.filePath}: ${why}`);
    };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return bad('not valid JSON');
    }
    const root = parsed as { version?: unknown; chats?: unknown };
    if (!root || typeof root !== 'object' || root.version !== 1) bad('expected {"version": 1, "chats": {...}}');
    const chats = root.chats ?? {};
    if (typeof chats !== 'object' || Array.isArray(chats)) bad('"chats" must be an object');

    const next = new Map<string, ChatDefault>();
    for (const [chatId, value] of Object.entries(chats as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) bad(`chats.${chatId} must be an object`);
      const entry: ChatDefault = {};
      for (const field of ['agent', 'model', 'cwd'] as const) {
        const v = (value as Record<string, unknown>)[field];
        if (v === undefined) continue;
        if (typeof v !== 'string' || !v.trim()) bad(`chats.${chatId}.${field} must be a non-empty string`);
        entry[field] = (v as string).trim();
      }
      if (entry.cwd && !path.isAbsolute(entry.cwd)) bad(`chats.${chatId}.cwd must be an absolute path`);
      next.set(chatId, entry);
    }
    this.chats = next;
  }

  get(chatId: string): ChatDefault | undefined {
    return this.chats.get(chatId);
  }
}
