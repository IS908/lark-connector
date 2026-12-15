import fs from 'node:fs/promises';
import path from 'node:path';
import { buildSideSessionKey, emptySession, emptySideSession, type SessionRecord } from '../../domain/session.js';

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);

/** Accepts anything that parsed as JSON and returns a well-formed record for `key`, or null. */
function normalise(key: string, raw: unknown): SessionRecord | null {
  const obj = asRecord(raw);
  if (!obj || obj.key !== key || typeof obj.chatId !== 'string') return null;
  const sideAgent = str(obj.sideAgent);
  const base = sideAgent
    ? emptySideSession(obj.chatId, str(obj.threadId) ?? undefined, sideAgent)
    : emptySession(obj.chatId, str(obj.threadId) ?? undefined);
  if (base.key !== key) return null;

  const models: Record<string, string> = {};
  for (const [k, v] of Object.entries(asRecord(obj.models) ?? {})) if (typeof v === 'string') models[k] = v;
  const handoff = asRecord(obj.pendingHandoff);
  const boundary = asRecord(obj.boundary);
  const visibility = asRecord(obj.memoryVisibility);
  const job = asRecord(obj.job);
  return {
    ...base,
    agent: str(obj.agent),
    sessionId: str(obj.sessionId),
    sessionAgent: str(obj.sessionAgent),
    cwd: str(obj.cwd),
    models,
    ...(handoff && typeof handoff.from === 'string' && typeof handoff.summary === 'string'
      ? { pendingHandoff: { from: handoff.from, summary: handoff.summary, createdAt: Number(handoff.createdAt) || 0, ...(handoff.compacted === true ? { compacted: true } : {}) } }
      : {}),
    rulesInjected: obj.rulesInjected === true,
    ...(boundary && Number.isInteger(boundary.generation) && (boundary.generation as number) >= 0
      ? {
          boundary: {
            generation: boundary.generation as number,
            ...(typeof boundary.cutoffMessageId === 'string' ? { cutoffMessageId: boundary.cutoffMessageId } : {}),
            ...(typeof boundary.cutoffTimestampMs === 'number' ? { cutoffTimestampMs: boundary.cutoffTimestampMs } : {}),
          },
        }
      : {}),
    ...(visibility && typeof visibility.policy === 'string'
      ? { memoryVisibility: { policy: visibility.policy, ...(typeof visibility.senderId === 'string' ? { senderId: visibility.senderId } : {}) } }
      : {}),
    ...(job && typeof job.id === 'string' && typeof job.name === 'string' ? { job: { id: job.id, name: job.name, continued: job.continued === true } } : {}),
    ...(str(obj.workdir) ? { workdir: str(obj.workdir)! } : {}),
    ...(str(obj.aliasOf) ? { aliasOf: str(obj.aliasOf)! } : {}),
    updatedAt: Number(obj.updatedAt) || 0,
  };
}

/**
 * One JSON file per session key. Writes are atomic (temp file + rename).
 * A file that cannot be read as a session is treated as "no session": the
 * conversation starts fresh instead of taking the instance down.
 */
export class FileSessionStore {
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly dir: string, private readonly log: (message: string) => void = () => {}) {}

  private fileFor(key: string): string {
    return path.join(this.dir, `${Buffer.from(key, 'utf8').toString('base64url')}.json`);
  }

  async get(key: string): Promise<SessionRecord | null> {
    let text: string;
    try {
      text = await fs.readFile(this.fileFor(key), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.log(`session store: cannot read ${key}: ${(err as Error).message}`);
      return null;
    }
    try {
      const record = normalise(key, JSON.parse(text));
      if (!record) this.log(`session store: ignoring malformed session file for ${key}`);
      return record;
    } catch {
      this.log(`session store: ignoring unreadable session file for ${key}`);
      return null;
    }
  }

  async put(record: SessionRecord): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const file = this.fileFor(record.key);
    const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
    const body = `${JSON.stringify({ ...record, updatedAt: Date.now() }, null, 2)}\n`;
    await fs.writeFile(tmp, body, { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, file);
  }

  /** Removes a record. Missing is fine. */
  async delete(key: string): Promise<void> {
    await fs.rm(this.fileFor(key), { force: true });
  }

  /** `update` for the record of one agent's own session inside a conversation. */
  updateSide(chatId: string, threadId: string | undefined, agentId: string, fn: (record: SessionRecord) => SessionRecord): Promise<SessionRecord> {
    return this.update(buildSideSessionKey(chatId, threadId, agentId), chatId, threadId, fn, () => emptySideSession(chatId, threadId, agentId));
  }

  /** Read-modify-write, serialised per key so concurrent updates never lose each other. */
  update(
    key: string, chatId: string, threadId: string | undefined, fn: (record: SessionRecord) => SessionRecord,
    create: () => SessionRecord = () => emptySession(chatId, threadId),
  ): Promise<SessionRecord> {
    const previous = this.chains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const current = (await this.get(key)) ?? create();
      const updated = fn(current);
      await this.put(updated);
      return updated;
    });
    this.chains.set(key, next);
    void next.catch(() => undefined).finally(() => {
      if (this.chains.get(key) === next) this.chains.delete(key);
    });
    return next;
  }
}
