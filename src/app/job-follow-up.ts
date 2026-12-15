import fs from 'node:fs/promises';
import path from 'node:path';
import { buildSessionKey, emptySession, type SessionRecord } from '../domain/session.js';

/** What the follow-up needs from the session store. */
interface Sessions {
  get(key: string): Promise<SessionRecord | null>;
  put(record: SessionRecord): Promise<void>;
}

export interface JobFollowUp {
  chatId: string;
  /** The messages the report was sent as. A reply to any of them is a reply to the report. */
  messageIds: string[];
  jobId: string;
  jobName: string;
  agentId: string;
  /** The model as the task names it, before alias resolution. */
  model: string | null;
  /** The agent session of the run that wrote the report. */
  sessionId: string | null;
  /** The directory that run worked in. */
  cwd: string;
}

/**
 * Makes the report of one run of a scheduled task the start of a conversation: whoever replies under
 * it talks to the agent that wrote it, in the session of that run. Every run gets its own, so the
 * conversations of different runs never mix, and the chat's own conversation is not involved.
 */
export async function registerJobFollowUp(sessions: Sessions, input: JobFollowUp): Promise<void> {
  const [first, ...rest] = input.messageIds;
  if (!first || !input.sessionId) return;
  await sessions.put({
    ...emptySession(input.chatId, first),
    agent: input.agentId,
    sessionId: input.sessionId,
    sessionAgent: input.agentId,
    cwd: input.cwd,
    workdir: input.cwd,
    models: input.model ? { [input.agentId]: input.model } : {},
    job: { id: input.jobId, name: input.jobName, continued: false },
  });
  for (const id of rest) {
    await sessions.put({ ...emptySession(input.chatId, id), job: { id: input.jobId, name: input.jobName, continued: false }, aliasOf: first });
  }
}

/**
 * The conversation an incoming message belongs to when it is a reply under a task report, at any
 * depth of the reply chain and whether or not the reply was opened as a topic. Undefined otherwise.
 */
export async function followUpThread(
  sessions: Pick<Sessions, 'get'>, message: { chatId: string; rootMessageId?: string; parentId?: string; threadId?: string },
): Promise<string | undefined> {
  const candidates = [...new Set([message.rootMessageId, message.parentId, message.threadId].filter((id): id is string => Boolean(id)))];
  for (const id of candidates) {
    const record = await sessions.get(buildSessionKey(message.chatId, id));
    if (record?.job) return record.aliasOf ?? id;
  }
  return undefined;
}

/** How long a report stays the start of a conversation after the last word was said under it. */
export const JOB_FOLLOW_UP_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

interface StoredFollowUp { file: string; chatId: string; threadId: string; jobId: string; aliasOf: string | null; updatedAt: number }
/** The record of an agent asked on the side in some conversation. */
interface StoredSideSession { file: string; chatId: string; threadId: string }

/** Every record of a report conversation in the session directory. Files that are anything else are skipped. */
async function storedFollowUps(sessionsDir: string, sideSessions?: StoredSideSession[]): Promise<StoredFollowUp[]> {
  const names = await fs.readdir(sessionsDir).catch(() => [] as string[]);
  const found: StoredFollowUp[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(sessionsDir, name);
    try {
      const record = JSON.parse(await fs.readFile(file, 'utf8')) as Partial<SessionRecord> | null;
      if (record && typeof record === 'object' && typeof record.sideAgent === 'string' && record.threadId) {
        sideSessions?.push({ file, chatId: String(record.chatId ?? ''), threadId: String(record.threadId) });
        continue;
      }
      if (!record || typeof record !== 'object' || !record.job || typeof record.job.id !== 'string') continue;
      found.push({
        file, chatId: String(record.chatId ?? ''), threadId: String(record.threadId ?? ''), jobId: record.job.id,
        aliasOf: typeof record.aliasOf === 'string' ? record.aliasOf : null, updatedAt: Number(record.updatedAt) || 0,
      });
    } catch {
      // unreadable or gone meanwhile: not ours to judge
    }
  }
  return found;
}

/**
 * Removes the records of conversations under task reports that nobody has touched for `maxAgeMs`.
 * Every run of every task leaves one, so without this they would pile up for ever. A reply under a
 * report that old is then an ordinary reply in the chat. The further messages of a report go when
 * its conversation goes, not on their own age. Returns how many records were removed.
 */
export async function sweepJobFollowUps(sessionsDir: string, maxAgeMs: number, now: number = Date.now()): Promise<number> {
  const sideSessions: StoredSideSession[] = [];
  const records = await storedFollowUps(sessionsDir, sideSessions);
  const gone = new Set<string>();
  const lastTouched = new Map(records.filter((r) => !r.aliasOf).map((r) => [`${r.chatId}\n${r.threadId}`, r.updatedAt]));
  let removed = 0;
  for (const record of records) {
    const age = record.aliasOf ? lastTouched.get(`${record.chatId}\n${record.aliasOf}`) ?? record.updatedAt : record.updatedAt;
    if (now - age <= maxAgeMs) continue;
    await fs.rm(record.file, { force: true });
    gone.add(`${record.chatId}\n${record.threadId}`);
    removed++;
  }
  await removeSideSessions(sideSessions, gone);
  return removed;
}

/** The sessions of agents that were asked on the side in a conversation that is gone have nothing to belong to. */
async function removeSideSessions(sideSessions: StoredSideSession[], gone: Set<string>): Promise<void> {
  for (const side of sideSessions) {
    if (gone.has(`${side.chatId}\n${side.threadId}`)) await fs.rm(side.file, { force: true });
  }
}

/**
 * Ends every conversation under the reports of one task. Called when the task is deleted and when a
 * task of that id is created: a task's id and directory come from its name, so a conversation left
 * by an earlier task of the same name would otherwise run in the new task's directory.
 */
export async function removeJobFollowUps(sessionsDir: string, jobId: string): Promise<number> {
  let removed = 0;
  const sideSessions: StoredSideSession[] = [];
  const gone = new Set<string>();
  for (const record of await storedFollowUps(sessionsDir, sideSessions)) {
    if (record.jobId !== jobId) continue;
    await fs.rm(record.file, { force: true });
    gone.add(`${record.chatId}\n${record.threadId}`);
    removed++;
  }
  await removeSideSessions(sideSessions, gone);
  return removed;
}
