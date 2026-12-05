// Ported from codex-lark-plugin v2.22.0: src/conversation-boundary.ts
/**
 * Conversation boundary: where the current stretch of a conversation begins.
 *
 * Only the pure filters of the reference file are here. The boundary state itself lives in the
 * session record of this project and reaches the memory code through a {@link BoundaryReader}.
 * The handoff summary of the reference is not part of the boundary any more.
 */
import type { BufferedMessage } from './buffer.js';

export interface ConversationBoundary {
  generation: number;
  cutoffMessageId?: string;
  cutoffTimestampMs?: number;
}

/** Returns the boundary of one chat or thread, or null when it has none. */
export type BoundaryReader = (chatId: string, threadId?: string) => Promise<ConversationBoundary | null>;

interface ContextTimestampSource {
  messageId?: string;
  timestampMs?: number;
  timestamp?: string;
}

export function filterBufferedMessagesAfterBoundary(
  messages: BufferedMessage[],
  boundary: ConversationBoundary | null | undefined,
): BufferedMessage[] {
  if (!boundary) return messages;
  return messages.filter((message) => isContextAfterBoundary(message, boundary));
}

export function filterParentContentAfterBoundary(
  parentContent: string | undefined,
  boundary: ConversationBoundary | null | undefined,
): string | undefined {
  if (!parentContent || !boundary) return parentContent;

  const filtered = parentContent.split('\n---\n').map((block) => {
    const metadata = parseContextBlockMetadata(block);
    if (isContextAfterBoundary(metadata, boundary)) return block;
    return formatBoundaryOmittedBlock(metadata, boundary);
  });
  return filtered.join('\n---\n');
}

function isContextAfterBoundary(
  source: ContextTimestampSource,
  boundary: ConversationBoundary,
): boolean {
  if (source.messageId && source.messageId === boundary.cutoffMessageId) return false;
  // The cutoff time is optional here (it was required in the reference). A boundary without one
  // cannot order anything in time, so it leaves out the cutoff message itself and nothing else.
  const cutoffTimestampMs = normalizeTimestampMs(boundary.cutoffTimestampMs);
  if (cutoffTimestampMs === undefined) return true;
  const timestampMs = normalizeTimestampMs(source.timestampMs) ?? normalizeTimestampText(source.timestamp);
  if (timestampMs === undefined) return false;
  return timestampMs > cutoffTimestampMs;
}

function parseContextBlockMetadata(block: string): ContextTimestampSource {
  return {
    ...(matchLine(block, 'message_id') ? { messageId: matchLine(block, 'message_id') } : {}),
    ...(normalizeTimestampMs(Number(matchLine(block, 'timestamp_ms'))) !== undefined
      ? { timestampMs: normalizeTimestampMs(Number(matchLine(block, 'timestamp_ms'))) }
      : {}),
    ...(matchLine(block, 'timestamp') ? { timestamp: matchLine(block, 'timestamp') } : {}),
  };
}

function formatBoundaryOmittedBlock(
  metadata: ContextTimestampSource,
  boundary: ConversationBoundary,
): string {
  return [
    'kind: lark_message',
    ...(metadata.messageId ? [`message_id: ${metadata.messageId}`] : []),
    'hydration_status: omitted',
    'reason: before_conversation_boundary',
    `generation: ${boundary.generation}`,
    ...(boundary.cutoffMessageId ? [`cutoff_message_id: ${boundary.cutoffMessageId}`] : []),
    ...(boundary.cutoffTimestampMs !== undefined ? [`cutoff_timestamp_ms: ${boundary.cutoffTimestampMs}`] : []),
  ].join('\n');
}

function matchLine(block: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = block.match(new RegExp(`^${escaped}:\\s*(.+?)\\s*$`, 'm'));
  return match?.[1]?.trim() || undefined;
}

function normalizeTimestampMs(value: number | undefined): number | undefined {
  if (!Number.isFinite(value) || value === undefined) return undefined;
  return Math.floor(value);
}

function normalizeTimestampText(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
