// Ported from codex-lark-plugin v2.22.0: src/codex-exec-actions.ts (save_memory) and src/codex-exec-action-schemas.ts
import { z } from 'zod';
import { sessionThreadId } from '../../domain/session.js';
import { MemoryCredentialMaterialError, MemoryPathError, type MemoryStore } from '../memory/file.js';
import type { ActionContext, ActionHandler, ActionResult, ParsedAction } from './action-channel.js';

const SaveMemorySchema = z.strictObject({
  type: z.literal('save_memory'),
  memory_type: z.enum(['profile', 'chat', 'thread']),
  content: z.string().min(1),
  reason: z.string().min(1),
  tier: z.enum(['public', 'private']).optional(),
  mode: z.enum(['append', 'replace']).optional(),
});

const USAGE = [
  '{"type":"save_memory","memory_type":"profile","content":"one fact per line","reason":"why it is worth remembering"}',
  '— remembers something for later conversations. "memory_type":"profile" stores a fact about the person you are talking to',
  '(private by default; add "tier":"public" only for facts that are fine to use in group chats);',
  '"chat" or "thread" stores a short note about this conversation. Use it when the user asks you to remember something. Never store passwords, tokens or keys.',
].join(' ');

const fail = (message: string): ActionResult => ({ ok: false, message });

/** Lets an agent store a fact about the current sender, or a note about the current conversation. */
export function saveMemoryHandler(deps: { store: MemoryStore }): ActionHandler {
  return {
    type: 'save_memory',
    usage: USAGE,
    async handle(raw: ParsedAction, ctx: ActionContext): Promise<ActionResult> {
      const parsed = SaveMemorySchema.safeParse(raw);
      if (!parsed.success) return fail(`Invalid save_memory action: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'action'}: ${i.message}`).join('; ')}`);
      const action = parsed.data;
      try {
        if (action.memory_type === 'profile') {
          // Always the sender of this turn — an agent cannot write into someone else's profile.
          await deps.store.saveProfile(ctx.senderId, action.content, action.tier ?? 'private', action.mode ?? 'append');
          return { ok: true, message: `Saved to the ${action.tier ?? 'private'} profile.` };
        }
        const threadId = sessionThreadId({ threadId: ctx.threadId });
        if (action.memory_type === 'thread') {
          if (!threadId) return fail('This conversation is not in a topic thread; use "memory_type":"chat" instead.');
          await deps.store.saveEpisode('thread', action.content, { chatId: ctx.chatId, threadId, userId: ctx.senderId });
          return { ok: true, message: 'Saved as a note on this topic.' };
        }
        await deps.store.saveEpisode('chat', action.content, { chatId: ctx.chatId, userId: ctx.senderId });
        return { ok: true, message: 'Saved as a note on this chat.' };
      } catch (err) {
        if (err instanceof MemoryCredentialMaterialError) return fail('Refused: the content looks like credential material, which is never stored.');
        if (err instanceof MemoryPathError) return fail('Refused: this conversation cannot be used as a memory location.');
        return fail(`save_memory failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  };
}
