// Ported from codex-lark-plugin v2.22.0: src/inbound-turn-pipeline.ts
import type {
  LarkChannel as SdkLarkChannel,
  ResourceDescriptor,
} from '@larksuite/channel';
import { appConfig } from '../../config.js';
import type { LarkMessage } from './lark-message.js';
import {
  AckReactionTracker,
  deleteAckReactionWithTransport,
} from './ack-reactions.js';
import { addSdkFileDownloads, addSdkImageDownloads } from './inbound-attachment-downloader.js';
import type { LarkTransport } from './lark-transport-contracts.js';
import { addQuotedContext } from './quoted-context-loader.js';

export interface LatestInboundMessageTracker {
  record(chatId: string, msg: { messageId: string; threadId?: string; rootMessageId?: string; timestamp: number }): void;
}

export interface ChatTypeWriter {
  set(chatId: string, chatType: 'p2p' | 'group'): void;
}

export interface PrepareInboundTurnDeps {
  latestMessageTracker: LatestInboundMessageTracker;
  ackReactions: AckReactionTracker;
  larkTransport: LarkTransport;
  chatTypeCache: ChatTypeWriter;
  botMessageTracker?: {
    get(messageId: string): { chatId?: string; threadId?: string } | undefined;
  };
}

export interface InboundTurnSource {
  resources?: ResourceDescriptor[];
  sdkChannel?: Pick<SdkLarkChannel, 'downloadResource' | 'fetchMessage' | 'addReaction'>;
}

export async function prepareInboundTurn(
  message: LarkMessage,
  deps: PrepareInboundTurnDeps,
  source: InboundTurnSource,
): Promise<void> {
  message.currentUserText ??= message.text;
  deps.latestMessageTracker.record(message.chatId, {
    messageId: message.messageId,
    threadId: message.threadId,
    ...(message.rootMessageId ? { rootMessageId: message.rootMessageId } : {}),
    timestamp: Date.now(),
  });
  deps.ackReactions.recordInbound(message.messageId);

  // Changed for lark-connector: a group message that did not mention the bot may well get no answer.
  // A reaction put on it now would be taken off again a moment later, in front of everybody. It is
  // acknowledged later, if the agent gets to work on it: see `acknowledgeInboundMessage`.
  if (!message.unmentionedGroupTrigger) addAckReaction(message, deps);

  // Changed for lark-connector: through the transport where it can download, which fetches a file as a
  // stream; the channel SDK itself hands it over as one buffer, however large.
  const downloads = typeof deps.larkTransport.downloadResource === 'function' ? deps.larkTransport : source.sdkChannel;
  await addSdkImageDownloads(message, source.resources ?? [], downloads);
  await addSdkFileDownloads(message, source.resources ?? [], downloads);

  await addQuotedContext(message, deps.larkTransport, {
    maxDepth: appConfig.quotedContextMaxDepth,
    maxBytes: appConfig.quotedContextMaxBytes,
  });

  if (message.chatType === 'p2p' || message.chatType === 'group') {
    deps.chatTypeCache.set(message.chatId, message.chatType);
  }
}

/**
 * Acknowledges a message that was not acknowledged when it arrived. The reaction is tracked like one
 * added on arrival, so the reply, or the decision not to reply, takes it off again.
 */
export function acknowledgeInboundMessage(
  message: LarkMessage,
  deps: Pick<PrepareInboundTurnDeps, 'ackReactions' | 'larkTransport'>,
): void {
  // The tracker only keeps reactions of messages it has seen recently; this one may have come in a while ago.
  deps.ackReactions.recordInbound(message.messageId);
  addAckReaction(message, deps);
}

function addAckReaction(
  message: LarkMessage,
  deps: Pick<PrepareInboundTurnDeps, 'ackReactions' | 'larkTransport'>,
): void {
  const ackEmoji = message.chatType === 'p2p' ? 'Typing' : appConfig.ackEmoji;
  if (!ackEmoji) return;

  deps.larkTransport.addReaction(message.messageId, ackEmoji).then((reactionId) => {
    if (!reactionId) return;
    const stored = deps.ackReactions.storeReaction(message.messageId, reactionId);
    if (stored.action === 'delete-now') {
      deleteAckReactionWithTransport(deps.larkTransport, stored.reaction, 'sdk-channel.delete_late');
    }
  }).catch(() => {});
}
