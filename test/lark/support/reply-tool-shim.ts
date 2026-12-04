// Test-only stand-in for `registerTools()` of codex-lark-plugin v2.22.0 (src/tools.ts).
//
// The reference smoke scripts drive the reply path through the MCP `reply` tool.
// The tool layer is not part of the ported set, so this shim keeps the scripts'
// call sites unchanged: same positional signature, and a `reply` handler that is
// the same thin wrapper around sendFeishuReply as the reference's src/tools/reply.ts
// (thrown errors and `isError` results become `{ isError: true, content }`).
// No other tool is registered; smoke cases that used other tools were dropped.
import type * as Lark from '@larksuiteoapi/node-sdk';
import type { AckReactionTracker } from '../../../src/infra/lark/ack-reactions.js';
import type { LarkTransport } from '../../../src/infra/lark/lark-transport-contracts.js';
import type { BotMessageTracker, LatestMessageTracker } from '../../../src/infra/lark/message-trackers.js';
import { sendFeishuReply, type ReplyRequest } from '../../../src/infra/lark/reply-sender.js';
import type { TurnObligationTracker } from '../../../src/infra/lark/turn-obligation.js';

/** Placeholder for the reference's memory store type; the shim ignores the argument. */
export type MemoryStore = Record<string, unknown>;

interface ToolServer {
  registerTool(name: string, config: unknown, handler: (args: any) => Promise<any>): void;
}

interface RecordingBuffer {
  record(chatId: string, entry: Record<string, unknown>): void;
}

export function registerTools(
  server: ToolServer,
  client: Lark.Client,
  _memoryStore: unknown,
  _identitySession: unknown,
  _channel: unknown,
  conversationBuffer?: RecordingBuffer,
  ackReactions?: AckReactionTracker,
  botMessageTracker?: BotMessageTracker,
  latestMessageTracker?: LatestMessageTracker,
  turnObligations?: TurnObligationTracker,
  _profileDistiller?: unknown,
  larkTransport?: LarkTransport | (() => LarkTransport),
): void {
  server.registerTool('reply', {}, async (args: ReplyRequest) => {
    let result;
    try {
      result = await sendFeishuReply(
        {
          client,
          transport: typeof larkTransport === 'function' ? larkTransport() : larkTransport,
          // The reference recorded the assistant turn in its conversation buffer; the port
          // exposes that point as onBotReply, mapped back here to the buffer entry shape.
          onBotReply: conversationBuffer
            ? (chatId, threadId, text) => conversationBuffer.record(chatId, {
              role: 'assistant',
              senderId: 'bot',
              text: text.slice(0, 500),
              timestamp: new Date().toISOString(),
              timestampMs: Date.now(),
              ...(threadId ? { threadId } : {}),
              messageType: 'text',
            })
            : undefined,
          ackReactions,
          botMessageTracker,
          latestMessageTracker,
          turnObligations,
        },
        args,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: 'text' as const, text: msg }], isError: true };
    }

    if (result.isError) {
      return { content: [{ type: 'text' as const, text: result.errorText ?? result.statusText }], isError: true };
    }
    return { content: [{ type: 'text' as const, text: result.statusText }] };
  });
}
