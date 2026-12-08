import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { BufferedMessage } from './buffer.js';
import { filterCredentialMaterial } from './privacy-rules.js';

/** At most this many turns of one chat are read back; the buffer itself never holds more. */
const MAX_RESTORED_PER_CHAT = 1000;

/**
 * The conversation buffer on disk, so that turns not yet archived into a summary survive a restart.
 *
 * One file per chat, one line per turn. Writes are synchronous: a turn is on disk before the next
 * one is looked at, and a chat sees a handful of them a minute at most. Nothing here throws: a
 * buffer that cannot be written is still a working buffer, only one that does not outlive the process.
 */
export class BufferJournal {
  private prepared = false;
  private failing = false;

  constructor(
    private readonly dir: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  append(chatId: string, message: BufferedMessage): void {
    this.attempt(() => {
      const line = this.line(chatId, message);
      if (line === null) return;
      this.prepare();
      fs.appendFileSync(this.file(chatId), `${line}\n`, { mode: 0o600 });
    });
  }

  /** Makes the file of one chat hold exactly these turns; none at all removes it. */
  replace(chatId: string, messages: BufferedMessage[]): void {
    this.attempt(() => {
      const file = this.file(chatId);
      const lines = messages.map((message) => this.line(chatId, message)).filter((line) => line !== null);
      if (lines.length === 0) {
        fs.rmSync(file, { force: true });
        return;
      }
      this.prepare();
      const staging = `${file}.tmp`;
      fs.writeFileSync(staging, `${lines.join('\n')}\n`, { mode: 0o600 });
      fs.renameSync(staging, file);
    });
  }

  /** Every chat's turns as they were last written. Lines that cannot be read are left out. */
  load(): Map<string, BufferedMessage[]> {
    const chats = new Map<string, BufferedMessage[]>();
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((name) => name.endsWith('.jsonl')).sort();
    } catch {
      return chats;
    }
    for (const name of names) {
      let content: string;
      try {
        content = fs.readFileSync(path.join(this.dir, name), 'utf8');
      } catch {
        continue;
      }
      for (const line of content.split('\n')) {
        const entry = parseLine(line);
        if (!entry) continue;
        const messages = chats.get(entry.chatId) ?? [];
        messages.push(entry.message);
        chats.set(entry.chatId, messages);
      }
    }
    for (const [chatId, messages] of chats) {
      if (messages.length > MAX_RESTORED_PER_CHAT) chats.set(chatId, messages.slice(-MAX_RESTORED_PER_CHAT));
    }
    return chats;
  }

  /** A chat id is data from outside: it names the file through a digest, never as a path. */
  private file(chatId: string): string {
    return path.join(this.dir, `${createHash('sha256').update(chatId).digest('hex').slice(0, 32)}.jsonl`);
  }

  /** One turn as a line, without what looks like a credential. Null when nothing of it may be stored. */
  private line(chatId: string, message: BufferedMessage): string | null {
    const text = filterCredentialMaterial(message.text).content;
    if (!text.trim()) return null;
    return JSON.stringify({ chatId, message: { ...message, text } });
  }

  private prepare(): void {
    if (this.prepared) return;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.dir, 0o700);
    this.prepared = true;
  }

  private attempt(write: () => void): void {
    try {
      write();
      this.failing = false;
    } catch (err) {
      // Said once per run of failures, and without the turn itself.
      if (!this.failing) {
        const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown error';
        this.log(`[memory] the conversation buffer could not be written to disk (${code}); turns that are not archived yet will not survive a restart`);
      }
      this.failing = true;
    }
  }
}

function parseLine(line: string): { chatId: string; message: BufferedMessage } | null {
  if (!line.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  const entry = parsed as { chatId?: unknown; message?: Partial<Record<keyof BufferedMessage, unknown>> };
  const message = entry?.message;
  if (typeof entry?.chatId !== 'string' || !entry.chatId || !message || typeof message !== 'object') return null;
  if (message.role !== 'user' && message.role !== 'assistant') return null;
  if (typeof message.senderId !== 'string' || typeof message.text !== 'string' || typeof message.timestamp !== 'string') return null;
  const optionalText = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
  const messageId = optionalText(message.messageId);
  const threadId = optionalText(message.threadId);
  const messageType = optionalText(message.messageType);
  const messagePosition = optionalText(message.messagePosition);
  return {
    chatId: entry.chatId,
    message: {
      role: message.role,
      senderId: message.senderId,
      text: message.text,
      timestamp: message.timestamp,
      ...(messageId ? { messageId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(messageType ? { messageType } : {}),
      ...(typeof message.timestampMs === 'number' && Number.isFinite(message.timestampMs) ? { timestampMs: message.timestampMs } : {}),
      ...(messagePosition ? { messagePosition } : {}),
    },
  };
}
