// Ported from codex-lark-plugin v2.22.0: src/lark-message.ts
import type {
  CardActionEvent,
  CardActionResponse,
  CommentEvent,
  LarkChannel as SdkLarkChannel,
  NormalizedMessage,
  ReactionEvent,
} from '@larksuite/channel';
import type { SdkLarkTransportChannel } from './lark-transport-contracts.js';

export interface LarkMessage {
  messageId: string;
  chatId: string;
  chatType: string; // 'p2p' | 'group'
  senderId: string;
  senderName?: string;
  chatName?: string;
  text: string;
  /** Unenriched current-turn user text. Routing classifiers must not inspect stored memory or quoted content. */
  currentUserText?: string;
  /** Unbatched text from the authenticated IM event, used for workspace selection. */
  workspaceDirectiveText?: string;
  /** Unenriched source envelope that may include selected document or parent-comment context. */
  sourceContextText?: string;
  messageType: string;
  parentId?: string;
  parentContent?: string;
  threadId?: string;
  rootMessageId?: string;
  /**
   * Set when this message is a reply under a scheduled task's report: the conversation it belongs to,
   * which is not the chat's own. See `sessionThreadId`.
   */
  sessionThread?: string;
  timestampMs?: number;
  messagePosition?: string;
  mentions?: Array<{ id: string; name: string }>;
  /** True when this bot's open_id appears in mentions. Forwarded to the agent as meta.bot_mentioned. */
  botMentioned?: boolean;
  /**
   * Set when the message is a question to one or several agents on the side (/ask): who is asked. The
   * conversation stays with its own agent. `text` is then the question alone.
   */
  askAgents?: Array<{ agentId: string; model?: string }>;
  /** True when a trusted group allowlist let a non-@mention message reach the agent. */
  unmentionedGroupTrigger?: boolean;
  attachments?: Array<{ fileKey: string; fileName: string; fileType: string }>;
  rawContent: string;
  /**
   * Stored memory selected for this turn, filled in by the memory hook before the message handler runs.
   * `full` is everything selected; `deduped` leaves out what the current agent session was already given.
   * `policy` is the connector's own instruction on handling private profile lines in a group.
   */
  memory?: { full: string; deduped: string; policy?: string; recentTurns?: string };
  imagePath?: string;
  imagePaths?: string[];
  /** File keys aligned with imagePath/imagePaths for server-downloaded inbound images. */
  downloadedImageFileKeys?: string[];
  /** Local paths of inbound file attachments downloaded into the inbox directory. */
  filePaths?: string[];
  /** One human-readable reason per inbound attachment that could not be downloaded (too large, timeout, API failure). */
  attachmentErrors?: string[];
  /** Set for a comment in a cloud document that mentioned the bot; see doc-comment.ts. */
  docComment?: {
    /** The document as the event named it. */
    fileToken: string;
    commentId: string;
    fileType: string;
    replyId?: string;
    /** The document the comment API is called with: the one behind the node, for a document inside a wiki. */
    target?: { fileToken: string; fileType: string };
    /** The comment is on the whole document, not on a selection. */
    isWhole?: boolean;
    /** The comment holds no text beyond the mention. */
    noText?: boolean;
    docTitle?: string;
    /** The text the comment was made on. */
    selectedText?: string;
    /** What was said in the thread before this comment, oldest first. */
    earlierReplies?: string[];
    /** Local file with the document's text, when it could be read. */
    docTextPath?: string;
    /** Why there is no such file. */
    docTextUnavailable?: 'unsupported-type' | 'unreadable';
  };
  reaction?: {
    emojiType: string;
    operatorId: string;
    targetMessageId: string;
    source: 'sdk';
    targetMessageType?: string;
    targetText?: string;
  };
}

export type MessageHandler = (message: LarkMessage) => Promise<void>;
export type ControlMessageHandler = (message: LarkMessage) => Promise<boolean>;
export type LarkCardActionResponse = CardActionResponse;
export type CardActionHandler = (
  event: CardActionEvent,
) => Promise<LarkCardActionResponse | undefined>;

export interface ChatVisibilityProvider {
  isPrivateChat(chatId: string): boolean;
}

export interface SdkChannelRuntimeTarget {
  setSdkTransportChannel(sdkChannel: SdkLarkTransportChannel): void;
  handleSdkMessageEvent(
    sdkMessage: NormalizedMessage,
    sdkChannel?: Pick<SdkLarkChannel, 'downloadResource' | 'fetchMessage' | 'addReaction'>,
  ): Promise<void>;
  handleSdkReactionEvent(reaction: ReactionEvent): Promise<void>;
  handleSdkCommentEvent(comment: CommentEvent, sdkChannel?: Pick<SdkLarkChannel, 'comments'>): Promise<void>;
  handleSdkCardActionEvent(
    event: CardActionEvent,
  ): Promise<LarkCardActionResponse | undefined>;
  setBotOpenId(openId: string | undefined): void;
}
