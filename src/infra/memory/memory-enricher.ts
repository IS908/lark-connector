// Ported from codex-lark-plugin v2.22.0: src/memory-enricher.ts
import { appConfig } from '../../config.js';
import type { LarkMessage } from '../lark/lark-message.js';
import type { ConversationBuffer } from './buffer.js';
import type { MemoryStore } from './file.js';
import {
  createMemoryDedupScopeKey,
  type MemoryContextBlock,
  type MemoryContextDeduper,
} from './memory-context-dedup.js';
import { enrichmentPrompt } from './memory-prompts.js';
import { buildRecentThreadContext } from './recent-thread-context.js';
import {
  filterBufferedMessagesAfterBoundary,
  filterParentContentAfterBoundary,
  type BoundaryReader,
} from './boundary.js';
import {
  profileContextPromptPolicy,
  resolveProfileContextPolicy,
} from './profile-context-policy.js';

export interface MemoryEnrichmentDeps {
  memoryStore: MemoryStore | null;
  conversationBuffer: ConversationBuffer | null;
  memoryDeduper: MemoryContextDeduper;
  /**
   * Reads the conversation boundary of the message's chat/thread from the session record.
   * Called once per message. Omitted, or resolving to null, means no boundary. A rejection is
   * not caught here: it fails the enrichment.
   */
  readBoundary?: BoundaryReader;
  auditProfileAccess?: (record: MemoryProfileAccessAuditRecord) => Promise<void> | void;
  log?: (line: string) => void;
}

export interface MemoryProfileAccessAuditRecord {
  messageId: string;
  chatId: string;
  chatType: string;
  requesterId: string;
  profileOwnerId: string;
  consultedTiers: Array<'public' | 'private'>;
  decision:
    | 'sender_private_chat'
    | 'sender_group_private_context'
    | 'group_introspection_public_only'
    | 'group_missing_source_public_only'
    | 'non_chat_public_only'
    | 'mentioned_user_public_only';
}

async function auditProfileAccess(
  deps: MemoryEnrichmentDeps,
  record: MemoryProfileAccessAuditRecord,
): Promise<void> {
  try {
    await deps.auditProfileAccess?.(record);
  } catch {
    // Memory access auditing is best-effort and must not break message delivery.
  }
}

/** The parts {@link enrichLarkMessageWithMemory} assembles into one prompt text. */
export interface MemoryEnrichment {
  /** Profile, episode and skill blocks after deduplication; '' when there is nothing to inject. */
  memoryContext: string;
  /** `msg.parentContent` with blocks from before the conversation boundary replaced by an "omitted" stub. */
  parentContent: string | undefined;
  /** The last few buffered turns of this chat/thread, the current message last. */
  recentThreadContext: string | undefined;
  /** Group chats only: the instruction that goes with the profile context. */
  profileContextPolicy: string | undefined;
}

/** Same as the reference: memory context, quoted message and current message as one prompt text. */
export async function enrichLarkMessageWithMemory(
  msg: LarkMessage,
  deps: MemoryEnrichmentDeps,
): Promise<string> {
  const enrichment = await collectMemoryEnrichment(msg, deps);
  return enrichmentPrompt(
    enrichment.memoryContext,
    enrichment.parentContent,
    msg.senderId,
    msg.chatId,
    msg.text,
    enrichment.recentThreadContext,
    enrichment.profileContextPolicy,
  );
}

/** The retrieval behind {@link enrichLarkMessageWithMemory}, for callers that lay out the prompt themselves. */
export async function collectMemoryEnrichment(
  msg: LarkMessage,
  deps: MemoryEnrichmentDeps,
): Promise<MemoryEnrichment> {
  const boundary = (await deps.readBoundary?.(msg.chatId, msg.threadId)) ?? null;
  const profilePolicy = resolveProfileContextPolicy(msg);
  const bufferedMessages = deps.conversationBuffer
    ? filterBufferedMessagesAfterBoundary(deps.conversationBuffer.getMessages(msg.chatId), boundary)
    : [];
  const parentContent = filterParentContentAfterBoundary(msg.parentContent, boundary);
  const recentThreadContext = deps.conversationBuffer
    ? buildRecentThreadContext({
        chatId: msg.chatId,
        threadId: msg.threadId,
        currentMessageId: msg.messageId,
        messages: bufferedMessages,
        quotedContent: parentContent,
      })
    : undefined;

  if (!deps.memoryStore) {
    return {
      memoryContext: '',
      parentContent,
      recentThreadContext,
      profileContextPolicy: profileContextPromptPolicy(msg, profilePolicy),
    };
  }

  deps.memoryDeduper.setWindowMs(appConfig.memoryDedupWindowMs);
  const blocks: MemoryContextBlock[] = [];

  let searchQuery = msg.text;
  if (msg.text.length < 15 && deps.conversationBuffer) {
    const recent = bufferedMessages.slice(-3);
    const context = recent.map(m => m.text).join(' ');
    if (context.length > 0) {
      searchQuery = `${context} ${msg.text}`;
    }
  }

  const profile = await deps.memoryStore
    .getProfile(msg.senderId, msg.senderId, {
      includePrivate: profilePolicy.mode === 'sender-private',
    })
    .catch(() => null);
  await auditProfileAccess(deps, {
    messageId: msg.messageId,
    chatId: msg.chatId,
    chatType: msg.chatType,
    requesterId: msg.senderId,
    profileOwnerId: msg.senderId,
    consultedTiers: profilePolicy.mode === 'sender-private' ? ['public', 'private'] : ['public'],
    decision: profilePolicy.reason,
  });
  if (profile) {
    blocks.push({
      key: `profile:${msg.senderId}`,
      kind: 'profile',
      label: profilePolicy.mode === 'sender-private' && msg.chatType === 'group'
        ? '[User Profile: public + current-sender private]'
        : '[User Profile]',
      content: profile,
    });
  }

  if (msg.mentions?.length) {
    for (const mention of msg.mentions) {
      if (mention.id && mention.id !== msg.senderId) {
        const mentionProfile = await deps.memoryStore
          .getProfile(mention.id, msg.senderId)
          .catch(() => null);
        await auditProfileAccess(deps, {
          messageId: msg.messageId,
          chatId: msg.chatId,
          chatType: msg.chatType,
          requesterId: msg.senderId,
          profileOwnerId: mention.id,
          consultedTiers: ['public'],
          decision: 'mentioned_user_public_only',
        });
        if (mentionProfile) {
          blocks.push({
            key: `mentioned_profile:${mention.id}`,
            kind: 'mentioned_profile',
            label: `[Mentioned User: ${mention.name}]`,
            content: mentionProfile,
          });
        }
      }
    }
  }

  if (msg.threadId) {
    const threadEps = await deps.memoryStore
      .searchEpisodes(searchQuery, { chatId: msg.chatId, threadId: msg.threadId })
      .catch(() => []);
    const filtered = threadEps.filter(ep => ep.score === undefined || ep.score >= appConfig.minSearchScore);
    for (const [index, ep] of filtered.entries()) {
      const scoreTag = ep.score !== undefined ? ` · score:${ep.score.toFixed(2)}` : '';
      const dateTag = ep.timestamp.slice(0, 10);
      blocks.push({
        key: `thread_episode:${ep.id ?? `${ep.timestamp}:${index}`}`,
        kind: 'thread_episode',
        label: `[Thread Context${scoreTag} · ${dateTag}]`,
        content: ep.content,
      });
    }
  }

  const chatEps = await deps.memoryStore
    .searchEpisodes(searchQuery, { chatId: msg.chatId })
    .catch(() => []);
  const filteredChat = chatEps.filter(ep => ep.score === undefined || ep.score >= appConfig.minSearchScore);
  for (const [index, ep] of filteredChat.entries()) {
    const scoreTag = ep.score !== undefined ? ` · score:${ep.score.toFixed(2)}` : '';
    const dateTag = ep.timestamp.slice(0, 10);
    blocks.push({
      key: `chat_episode:${ep.id ?? `${ep.timestamp}:${index}`}`,
      kind: 'chat_episode',
      label: `[Chat Context${scoreTag} · ${dateTag}]`,
      content: ep.content,
    });
  }

  const skills = await deps.memoryStore.searchSkills(searchQuery).catch(() => []);
  const filteredSkills = skills.filter(s => s.score === undefined || s.score >= appConfig.minSearchScore);
  for (const skill of filteredSkills) {
    const scoreTag = skill.score !== undefined ? ` · score:${skill.score.toFixed(2)}` : '';
    const skillPath = `${appConfig.memoriesDir}/skills/${skill.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.md`;
    blocks.push({
      key: `skill:${skill.name.toLowerCase()}`,
      kind: 'skill',
      label: `[Skill: ${skill.name}${scoreTag}]`,
      content: `${skill.description}\n→ ${skillPath}`,
    });
  }

  const scopeKey = createMemoryDedupScopeKey(msg.chatId, msg.threadId);
  const deduped = deps.memoryDeduper.filter(scopeKey, blocks);
  const memoryContext = deduped.memoryContext;
  if (blocks.length > 0) {
    deps.log?.(
      `[memory-dedup] scope=${scopeKey} injected=${deduped.injectedCount} suppressed=${deduped.suppressedCount} bytes_saved=${deduped.bytesSaved}`
    );
  }
  return {
    memoryContext,
    parentContent,
    recentThreadContext,
    profileContextPolicy: profileContextPromptPolicy(msg, profilePolicy),
  };
}
