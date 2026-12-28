// Ported from codex-lark-plugin v2.22.0: src/codex-exec-actions.ts (send_message) and src/codex-exec-action-schemas.ts
import { constants as fsConstants, createWriteStream } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { readBoundary, type ReadBoundary } from '../../domain/chat-files.js';
import type { ReplyRequest, ReplyRichPart, ReplySendResult } from '../lark/reply-sender.js';
import type { ActionContext, ActionHandler, ActionResult, ParsedAction } from './action-channel.js';

const SourceSchema = z.enum(['local_path', 'current_message:first_image', 'quoted_message:first_image']);

const AttachmentSchema = z.strictObject({
  kind: z.enum(['image', 'file']),
  source: SourceSchema,
  path: z.string().min(1).optional(),
  text: z.string().optional(),
});

const RichSchema = z.strictObject({
  kind: z.literal('rich'),
  parts: z.array(z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('text'), text: z.string() }),
    z.strictObject({ type: z.literal('image'), source: SourceSchema, path: z.string().min(1).optional(), alt: z.string().optional() }),
  ])).min(1),
});

const SendMessageSchema = z.strictObject({
  type: z.literal('send_message'),
  message: z.union([AttachmentSchema, RichSchema]),
  reply_in_thread: z.boolean().optional(),
});

type Source = z.infer<typeof SourceSchema>;

const USAGE = [
  '{"type":"send_message","message":{"kind":"file","source":"local_path","path":"/absolute/path/report.pdf","text":"optional caption"}}',
  '— sends a file; use "kind":"image" for a picture, "source":"current_message:first_image" to send back the image the user sent,',
  'or {"kind":"rich","parts":[{"type":"text","text":"..."},{"type":"image","source":"local_path","path":"/abs/fig.png"}]} for text and images in order.',
].join(' ');

const fail = (message: string): ActionResult => ({ ok: false, message });

export interface SendLimits {
  /** The connector's own credentials and state. */
  protectedPaths: string[];
  /** Areas that hold every chat's files; only the turn's own directories inside them may be sent from. */
  chatAreas: string[];
}

/**
 * The turn's read boundary with symlinks resolved, to compare against a resolved file path.
 * Inside a chat area an own directory is located by its name under the resolved area, never by following
 * a link: a link sitting where the chat's directory should be must not make another chat's directory its own.
 */
async function resolvedBoundary(limits: SendLimits, own: string[]): Promise<ReadBoundary> {
  const real = (p: string): Promise<string> => fs.realpath(p).catch(() => path.resolve(p));
  const areas = await Promise.all(limits.chatAreas.map(async (area) => ({ lexical: path.resolve(area), real: await real(area) })));
  const ownResolved = await Promise.all(own.map((dir) => {
    const lexical = path.resolve(dir);
    const area = areas.find((a) => lexical.startsWith(a.lexical + path.sep));
    return area ? path.join(area.real, path.relative(area.lexical, lexical)) : real(lexical);
  }));
  return readBoundary({
    protectedPaths: await Promise.all(limits.protectedPaths.map(real)), chatAreas: areas.map((a) => a.real), own: ownResolved,
  });
}

const REFUSALS = {
  protected: 'Sending this file is not allowed: it belongs to the connector itself.',
  'other-chat': 'Sending this file is not allowed: it belongs to another conversation.',
  'outside-own': 'Sending this file is not allowed: it is not inside the working directory of this turn.',
} as const;

/** What a file or directory is, whatever its path is spelled like: two paths to the same thing give the same identity. */
const identity = (stat: { dev: bigint; ino: bigint }): string => `${stat.dev}:${stat.ino}`;

/** Identities of the given paths. Missing ones are skipped. `asPlaced` takes the entry itself and only if it is a directory, never what a link points to. */
async function identities(paths: string[], how: 'follow' | 'asPlaced'): Promise<Set<string>> {
  const found = new Set<string>();
  for (const p of paths) {
    try {
      const stat = how === 'follow' ? await fs.stat(p, { bigint: true }) : await fs.lstat(p, { bigint: true });
      if (how === 'asPlaced' && !stat.isDirectory()) continue;
      found.add(identity(stat));
    } catch { /* nothing there: nothing to match */ }
  }
  return found;
}

/**
 * Why the file at `real` (a resolved path) may not be sent, or null.
 * Decided by walking up from the file and comparing each directory's identity with the boundary, so that
 * another spelling of the same location gives the same answer.
 */
async function refusal(real: string, fileIdentity: string, limits: SendLimits, own: string[], ownOnly = false): Promise<keyof typeof REFUSALS | null> {
  const boundary = await resolvedBoundary(limits, own);
  const protectedIds = await identities(boundary.protectedPaths, 'follow');
  const areaIds = await identities(boundary.otherChats, 'follow');
  const ownIds = await identities(boundary.allowed, 'asPlaced');
  if (protectedIds.has(fileIdentity)) return 'protected';
  const above: string[] = [];
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    above.push(identity(await fs.lstat(dir, { bigint: true })));
    if (dir === path.dirname(dir)) break;
  }
  if (above.some((id) => protectedIds.has(id))) return 'protected';
  // Nearest first: inside one of the turn's own directories is fine; inside a chat area without passing one is not.
  for (const id of above) {
    if (ownIds.has(id)) return null;
    if (areaIds.has(id)) return 'other-chat';
  }
  // The stricter rule: the file has to lie in one of the turn's own directories, wherever those are.
  if (ownOnly) {
    const everyOwn = await identities(own.map((dir) => path.resolve(dir)), 'asPlaced');
    if (!above.some((id) => everyOwn.has(id))) return 'outside-own';
  }
  return null;
}

/**
 * Open the file an action named and check it. The connector reads the file itself, outside any agent
 * sandbox, so the turn's boundary is enforced here. Everything is checked on the opened file: what is
 * read later is what was checked, whatever happens to the path in the meantime.
 */
async function openChecked(source: Source, rawPath: string | undefined, ctx: SendFrom, limits: SendLimits, ownOnly = false, maxBytes?: number): Promise<{ handle: FileHandle; resolved: string } | { error: string }> {
  if (source === 'quoted_message:first_image') return { error: 'source quoted_message:first_image is not supported in this version.' };
  let resolved: string;
  if (source === 'current_message:first_image') {
    const first = ctx.currentImagePaths[0];
    if (!first) return { error: 'No image came with the current message for source current_message:first_image.' };
    resolved = first;
  } else {
    if (!rawPath) return { error: 'A "path" is required for source local_path.' };
    resolved = path.isAbsolute(rawPath) ? rawPath : path.resolve(ctx.cwd, rawPath);
  }
  let handle: FileHandle | null = null;
  try {
    if (!(await fs.stat(resolved)).isFile()) return { error: `Not a regular file: ${resolved}` };
    handle = await fs.open(resolved, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile()) return { error: `Not a regular file: ${resolved}` };
    // A second name for a file can sit anywhere, so where this name sits says nothing about whose file it is.
    if (opened.nlink > 1n) return { error: 'Sending this file is not allowed: it has more than one name on disk (a hard link). Make a copy and send the copy.' };
    const real = await fs.realpath(resolved);
    if (identity(await fs.lstat(real, { bigint: true })) !== identity(opened)) return { error: 'The file changed while it was being checked. Try again.' };
    const reason = await refusal(real, identity(opened), limits, ctx.ownDirs ?? [ctx.cwd], ownOnly);
    if (reason) return { error: REFUSALS[reason] };
    // After the checks on whose file it is: the size of a file that may not be sent is nobody's business.
    if (maxBytes !== undefined && opened.size > BigInt(maxBytes)) {
      return { error: `The file is too large to send: ${(Number(opened.size) / MB).toFixed(1)} MB, and the largest Feishu takes here is ${Math.floor(maxBytes / MB)} MB.` };
    }
    const checked = handle;
    handle = null;
    return { handle: checked, resolved };
  } catch {
    return { error: `File not found: ${resolved}` };
  } finally {
    await handle?.close();
  }
}

/** Copy the checked file into a directory only the connector uses, under its own name, and return the copy's path. */
async function stage(handle: FileHandle, name: string, stagingDir: string): Promise<{ dir: string; file: string }> {
  await fs.mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const dir = await fs.mkdtemp(path.join(stagingDir, 'send-'));
  const file = path.join(dir, name);
  await pipeline(handle.createReadStream({ start: 0, autoClose: false }), createWriteStream(file, { flags: 'wx', mode: 0o600 }));
  return { dir, file };
}

/** Where a turn sends from: what its relative paths resolve against, and the directories that are its own. */
export type SendFrom = Pick<ActionContext, 'cwd' | 'ownDirs' | 'currentImagePaths'>;

const MB = 1024 * 1024;
/** What Feishu takes in one upload. Checked before a file is copied aside and read, not left to the upload to refuse. */
export const MAX_SEND_FILE_BYTES = 30 * MB;
export const MAX_SEND_IMAGE_BYTES = 10 * MB;

interface PrepareDeps {
  limits: SendLimits;
  /** The largest file to accept. */
  maxBytes?: number;
  stagingDir?: string;
  /** Only a file inside one of the turn's own directories: stricter than the action, which also sends from elsewhere on the machine. */
  ownOnly?: boolean;
}

/**
 * The path to upload for a file a turn named by a local path, or why it may not be sent. With a staging
 * directory the path is that of a copy made right after the check, in a directory recorded in `staged`
 * for the caller to remove once the upload is over.
 */
export async function prepareLocalFile(rawPath: string, from: SendFrom, deps: PrepareDeps, staged: string[]): Promise<{ path: string } | { error: string }> {
  return prepareFile('local_path', rawPath, from, deps, staged);
}

async function prepareFile(
  source: Source, rawPath: string | undefined, from: SendFrom, deps: PrepareDeps, staged: string[],
): Promise<{ path: string } | { error: string }> {
  const opened = await openChecked(source, rawPath, from, deps.limits, deps.ownOnly, deps.maxBytes);
  if ('error' in opened) return opened;
  try {
    if (!deps.stagingDir) return { path: opened.resolved };
    const copy = await stage(opened.handle, path.basename(opened.resolved), deps.stagingDir);
    staged.push(copy.dir);
    return { path: copy.file };
  } catch (err) {
    return { error: `Could not prepare the file for sending: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    await opened.handle.close();
  }
}

/** Lets an agent send a file, an image, or ordered text-and-image content to the chat it is answering. */
export function sendMessageHandler(deps: {
  sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
  /** Files and directories that must never leave the machine through this action (the connector's own credentials and state). */
  protectedPaths?: string[];
  /** Areas that hold every chat's files (attachments, turn directories, work directories): a turn sends only from its own directories there. */
  chatAreas?: string[];
  /**
   * A directory only the connector uses. When given, each file is copied there right after it was checked and
   * the copy is what gets uploaded, so a path that is changed after the check cannot change what is sent.
   */
  stagingDir?: string;
}): ActionHandler {
  const limits: SendLimits = { protectedPaths: deps.protectedPaths ?? [], chatAreas: deps.chatAreas ?? [] };

  /** The path to upload for one named file, or why not. Copies made on the way are recorded in `staged`. */
  const prepare = (source: Source, rawPath: string | undefined, ctx: ActionContext, staged: string[], kind: 'file' | 'image'): Promise<{ path: string } | { error: string }> => (
    prepareFile(source, rawPath, ctx, { limits, maxBytes: kind === 'image' ? MAX_SEND_IMAGE_BYTES : MAX_SEND_FILE_BYTES, ...(deps.stagingDir ? { stagingDir: deps.stagingDir } : {}) }, staged)
  );

  return {
    type: 'send_message',
    // Files and images go to a chat; a comment holds text only.
    chatOnly: true,
    usage: USAGE,
    async handle(raw: ParsedAction, ctx: ActionContext): Promise<ActionResult> {
      const parsed = SendMessageSchema.safeParse(raw);
      if (!parsed.success) return fail(`Invalid send_message action: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'action'}: ${i.message}`).join('; ')}`);
      const { message, reply_in_thread: replyInThread } = parsed.data;
      const staged: string[] = [];
      try {
        return await send(message, replyInThread, ctx, staged);
      } finally {
        for (const dir of staged) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };

  async function send(message: z.infer<typeof SendMessageSchema>['message'], replyInThread: boolean | undefined, ctx: ActionContext, staged: string[]): Promise<ActionResult> {
    const base: ReplyRequest = {
      chat_id: ctx.chatId,
      text: '',
      reply_to: ctx.replyTo,
      ...(replyInThread !== false && ctx.threadId ? { thread_id: ctx.threadId } : {}),
    };

    let request: ReplyRequest;
    let expectedFiles: number;
    if (message.kind === 'rich') {
      const parts: ReplyRichPart[] = [];
      for (const part of message.parts) {
        if (part.type === 'text') {
          parts.push({ type: 'text', text: part.text });
          continue;
        }
        const resolved = await prepare(part.source, part.path, ctx, staged, 'image');
        if ('error' in resolved) return fail(resolved.error);
        parts.push({ type: 'image', path: resolved.path, ...(part.alt ? { alt: part.alt } : {}) });
      }
      expectedFiles = parts.filter((p) => p.type === 'image').length;
      request = { ...base, richParts: parts };
    } else {
      const resolved = await prepare(message.source, message.path, ctx, staged, message.kind);
      if ('error' in resolved) return fail(resolved.error);
      expectedFiles = 1;
      request = { ...base, text: message.text ?? '', files: [{ path: resolved.path, type: message.kind }] };
    }

    let result: ReplySendResult;
    try {
      result = await deps.sendReply(request);
    } catch (err) {
      return fail(`send_message delivery failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (result.isError) return fail(result.errorText ?? result.statusText);
    if ((result.fileSentCount ?? 0) < expectedFiles) return fail(`Not everything was delivered: ${result.statusText}`);
    return { ok: true, message: `Sent (${result.statusText}).` };
  }
}
