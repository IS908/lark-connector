// Ported from codex-lark-plugin v2.22.0: src/codex-exec-actions.ts (send_message) and src/codex-exec-action-schemas.ts
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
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

/** True when `target` is one of the protected paths or lies inside one. Both sides are compared after resolving symlinks. */
async function isProtected(target: string, protectedPaths: string[]): Promise<boolean> {
  const real = await fs.realpath(target);
  for (const entry of protectedPaths) {
    const root = await fs.realpath(entry).catch(() => path.resolve(entry));
    if (real === root || real.startsWith(root + path.sep)) return true;
  }
  return false;
}

async function resolvePath(source: Source, rawPath: string | undefined, ctx: ActionContext, protectedPaths: string[]): Promise<{ path: string } | { error: string }> {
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
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isFile()) return { error: `Not a regular file: ${resolved}` };
    if (await isProtected(resolved, protectedPaths)) return { error: 'Sending this file is not allowed: it belongs to the connector itself.' };
  } catch {
    return { error: `File not found: ${resolved}` };
  }
  return { path: resolved };
}

/** Lets an agent send a file, an image, or ordered text-and-image content to the chat it is answering. */
export function sendMessageHandler(deps: {
  sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
  /** Files and directories that must never leave the machine through this action (the connector's own credentials and state). */
  protectedPaths?: string[];
}): ActionHandler {
  const protectedPaths = deps.protectedPaths ?? [];
  return {
    type: 'send_message',
    usage: USAGE,
    async handle(raw: ParsedAction, ctx: ActionContext): Promise<ActionResult> {
      const parsed = SendMessageSchema.safeParse(raw);
      if (!parsed.success) return fail(`Invalid send_message action: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'action'}: ${i.message}`).join('; ')}`);
      const { message, reply_in_thread: replyInThread } = parsed.data;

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
          const resolved = await resolvePath(part.source, part.path, ctx, protectedPaths);
          if ('error' in resolved) return fail(resolved.error);
          parts.push({ type: 'image', path: resolved.path, ...(part.alt ? { alt: part.alt } : {}) });
        }
        expectedFiles = parts.filter((p) => p.type === 'image').length;
        request = { ...base, richParts: parts };
      } else {
        const resolved = await resolvePath(message.source, message.path, ctx, protectedPaths);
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
    },
  };
}
