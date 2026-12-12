/**
 * The progress message as a card: one status line, and the steps folded away under a panel that the
 * reader opens when they want to see them.
 *
 * Two ways to keep such a card current, tried in this order:
 *  1. A card entity (CardKit): created once, sent once, then changed by its id. Only the two texts
 *     are replaced, so the panel stays as the reader has it. Needs the cardkit:card:write permission.
 *  2. An ordinary card message, kept current by patching the message with the whole card. Needs
 *     nothing beyond what sending messages needs.
 * Either can be changed any number of times, unlike a text message, which can be edited twenty times.
 * Streaming mode is not used: it exists for text that appears letter by letter, and while it is on a
 * card cannot be forwarded and closes by itself after ten minutes.
 *
 * Everything in the card that came from outside the connector (tool names, commands) is plain text:
 * as markdown, a command could turn into a link, a mention of the whole chat or formatting.
 */
import type { ProgressHandle, ProgressView } from '../../app/progress-reporter.js';
import type { ReplyRequest, ReplySendResult } from './reply-sender.js';

/** The part of the Feishu client this needs. */
export interface ProgressCardClient {
  cardkit: { v1: { card: {
    create(payload: { data: { type: string; data: string } }): Promise<{ code?: number; msg?: string; data?: { card_id?: string } }>;
    batchUpdate(payload: { data: { sequence: number; actions: string }; path: { card_id: string } }): Promise<{ code?: number; msg?: string }>;
    update(payload: { data: { card: { type: string; data: string }; sequence: number }; path: { card_id: string } }): Promise<{ code?: number; msg?: string }>;
  } } };
}

const STATUS_ID = 'status';
const STEPS_ID = 'steps';
/** A progress message that is an ordinary card message is known by this prefix and the message id. */
const MESSAGE_PREFIX = 'msg:';
/** After the card API said the app may not create entities, it is left alone this long before another try. */
const RETRY_AFTER_MS = 10 * 60 * 1000;
/** How many cards are remembered: where each is in its sequence, and whether it is closed. */
const MAX_CARDS = 500;
/** A call to the card API that takes longer than this is given up: the client itself sets no limit. */
const API_TIMEOUT_MS = 8_000;
/** The closing view is tried once more after this long when it did not get through. */
const CLOSE_RETRY_DELAY_MS = 1_000;

function plain(elementId: string, content: string, size?: string): object {
  return { tag: 'div', element_id: elementId, text: { tag: 'plain_text', content, ...(size ? { text_size: size } : {}) } };
}

function stepsText(view: ProgressView): string {
  const lines = view.steps.map((step) => {
    const line = step.detail ? `· ${step.name} · ${step.detail}` : `· ${step.name}`;
    return step.count > 1 ? `${line} ×${step.count}` : line;
  });
  if (view.omitted > 0) lines.unshift(`(${view.omitted} earlier steps not shown)`);
  return lines.length ? lines.join('\n') : '(no steps)';
}

const statusElement = (view: ProgressView): object => plain(STATUS_ID, view.status);
const stepsElement = (view: ProgressView): object => plain(STEPS_ID, stepsText(view), 'notation');

/** The whole card for a view (card JSON 2.0). */
export function buildProgressCard(view: ProgressView): object {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      // What the chat list shows for the message.
      summary: { content: view.status },
    },
    body: {
      elements: [
        statusElement(view),
        {
          tag: 'collapsible_panel',
          element_id: 'steps_panel',
          expanded: false,
          header: {
            title: { tag: 'plain_text', content: view.label ? `Steps · ${view.label}` : 'Steps' },
            vertical_align: 'center',
            icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
            icon_position: 'right',
            icon_expanded_angle: -180,
          },
          border: { color: 'grey', corner_radius: '5px' },
          vertical_spacing: '8px',
          padding: '8px 8px 8px 8px',
          elements: [stepsElement(view)],
        },
      ],
    },
  };
}

interface ApiFailure { platformCode?: number; status?: number }

function failureOf(err: unknown): ApiFailure {
  const response = (err as { response?: { status?: unknown; data?: { code?: unknown } } })?.response;
  return {
    ...(typeof response?.data?.code === 'number' ? { platformCode: response.data.code } : {}),
    ...(typeof response?.status === 'number' ? { status: response.status } : {}),
  };
}

/** What an API error says, without anything that could be a credential: the platform's code or the HTTP status. */
function reason(err: unknown): string {
  const { platformCode, status } = failureOf(err);
  if (platformCode !== undefined) return `code ${platformCode}`;
  if (status !== undefined) return `HTTP ${status}`;
  return err instanceof Error ? (err.message === 'timed out' ? 'timed out' : err.name) : 'unknown error';
}

/**
 * The platform answered and said no, for a reason that will still hold a moment later (a missing
 * permission above all). A dropped connection, a timeout, a rate limit or a server error is not that.
 */
function isRefusal(err: unknown): boolean {
  const { platformCode, status } = failureOf(err);
  if (status === 429 || (status !== undefined && status >= 500)) return false;
  return platformCode !== undefined || status === 400 || status === 401 || status === 403;
}

function ensureOk(response: { code?: number } | undefined): void {
  if (response && typeof response.code === 'number' && response.code !== 0) {
    throw Object.assign(new Error('the card API answered with an error code'), { response: { data: { code: response.code } } });
  }
}

interface CardState {
  /** The last sequence number used. Every call that changes a card entity needs a higher one. */
  sequence: number;
  /** Replacing the two texts failed for this card: it is replaced as a whole from then on. */
  wholeCard: boolean;
  /** The closing view was written, or is being written: no other view may follow it. */
  ended: boolean;
}

export class ProgressCards {
  private readonly client: () => ProgressCardClient;
  private readonly sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
  private readonly patchCard: ((messageId: string, card: object) => Promise<void>) | null;
  private readonly log: (line: string) => void;
  private readonly now: () => number;
  private readonly apiTimeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly cards = new Map<string, CardState>();
  /** Creating card entities is not attempted before this time. */
  private pausedUntil = 0;

  constructor(deps: {
    client: () => ProgressCardClient;
    sendReply: (request: ReplyRequest) => Promise<ReplySendResult>;
    /** Replaces the card of a card message. Without it there is no second way, only card entities. */
    patchCard?: (messageId: string, card: object) => Promise<void>;
    log?: (line: string) => void;
    now?: () => number;
    apiTimeoutMs?: number;
    retryDelayMs?: number;
  }) {
    this.client = deps.client;
    this.sendReply = deps.sendReply;
    this.patchCard = deps.patchCard ?? null;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? Date.now;
    this.apiTimeoutMs = deps.apiTimeoutMs ?? API_TIMEOUT_MS;
    this.retryDelayMs = deps.retryDelayMs ?? CLOSE_RETRY_DELAY_MS;
  }

  /**
   * Puts the card up where the turn's own messages go. Resolves with its handle, or null when no card
   * is on screen and the caller should show progress some other way. Never throws.
   */
  async open(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null> {
    const entity = await this.openEntity(target, view);
    if (entity !== 'unavailable') return entity;
    return this.openMessage(target, view);
  }

  /** Brings the card up to the view. Throws when the card could not be changed. */
  async update(id: string, view: ProgressView): Promise<void> {
    const state = this.cards.get(id);
    if (!state) throw new Error('unknown progress card');
    // A write that was held up (a slow call, a fallback after a failure) must not undo the close.
    if (state.ended && !view.ended) return;
    if (view.ended) state.ended = true;
    const write = id.startsWith(MESSAGE_PREFIX)
      ? () => this.patch(id.slice(MESSAGE_PREFIX.length), view)
      : () => this.updateEntity(id, state, view);
    try {
      await write();
    } catch (err) {
      // A card left at "Working" above a finished answer misleads: the last view gets a second try.
      if (!view.ended) throw err;
      await new Promise((resolve) => setTimeout(resolve, this.retryDelayMs));
      await write();
    }
  }

  /** `'unavailable'`: no entity could be created, another way may still work. null: created, but nothing is on screen. */
  private async openEntity(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null | 'unavailable'> {
    if (this.now() < this.pausedUntil) return 'unavailable';
    let cardId: string;
    try {
      const response = await this.call(() => this.client().cardkit.v1.card.create({ data: { type: 'card_json', data: JSON.stringify(buildProgressCard(view)) } }));
      if (!response?.data?.card_id) throw new Error('no card id');
      cardId = response.data.card_id;
    } catch (err) {
      if (isRefusal(err)) {
        this.pausedUntil = this.now() + RETRY_AFTER_MS;
        this.log(`[progress] a card entity could not be created (${reason(err)}); for the next ${RETRY_AFTER_MS / 60_000} minutes progress is shown another way. Card entities need the cardkit:card:write permission.`);
      } else {
        this.log(`[progress] a card entity could not be created (${reason(err)}); this turn's progress is shown another way`);
      }
      return 'unavailable';
    }
    const sent = await this.send(target, JSON.stringify({ type: 'card', data: { card_id: cardId } }));
    if (!sent) return null;
    this.remember(cardId);
    return { id: cardId, unlimited: true };
  }

  private async openMessage(target: { chat_id: string; reply_to?: string; thread_id?: string }, view: ProgressView): Promise<ProgressHandle | null> {
    if (!this.patchCard) return null;
    const sent = await this.send(target, JSON.stringify(buildProgressCard(view)));
    const messageId = sent?.messageIds?.[0];
    // A message that cannot be found again cannot be kept current.
    if (!messageId) return null;
    const id = `${MESSAGE_PREFIX}${messageId}`;
    this.remember(id);
    return { id, unlimited: true };
  }

  /** Sends an interactive message. Resolves with the result when a message went out, else null. Never throws. */
  private async send(target: { chat_id: string; reply_to?: string; thread_id?: string }, content: string): Promise<ReplySendResult | null> {
    try {
      const sent = await this.sendReply({ ...target, text: '', routing: 'standalone', rawMessage: { msgType: 'interactive', content } });
      return sent.isError || sent.sentCount < 1 ? null : sent;
    } catch {
      return null;
    }
  }

  private remember(id: string): void {
    if (this.cards.size >= MAX_CARDS) this.cards.delete(this.cards.keys().next().value as string);
    this.cards.set(id, { sequence: 0, wholeCard: false, ended: false });
  }

  private async patch(messageId: string, view: ProgressView): Promise<void> {
    await this.limited(this.patchCard!(messageId, buildProgressCard(view)));
  }

  private async updateEntity(cardId: string, state: CardState, view: ProgressView): Promise<void> {
    if (!state.wholeCard) {
      try {
        // Only the two texts: the panel itself is left as the reader has it, open or closed.
        const actions: object[] = [STATUS_ID, STEPS_ID].map((elementId) => ({
          action: 'update_element',
          params: { element_id: elementId, element: elementId === STATUS_ID ? statusElement(view) : stepsElement(view) },
        }));
        // The preview in the chat list is part of the card's settings, not of its elements.
        if (view.ended) actions.push({ action: 'partial_update_setting', params: { settings: { config: { summary: { content: view.status } } } } });
        const sequence = ++state.sequence;
        await this.call(() => this.client().cardkit.v1.card.batchUpdate({ data: { sequence, actions: JSON.stringify(actions) }, path: { card_id: cardId } }));
        return;
      } catch (err) {
        state.wholeCard = true;
        this.log(`[progress] the texts of a progress card could not be replaced (${reason(err)}); that card is replaced as a whole from now on`);
        // Meanwhile the turn may have ended and its closing view gone out.
        if (state.ended && !view.ended) return;
      }
    }
    const sequence = ++state.sequence;
    await this.call(() => this.client().cardkit.v1.card.update({
      data: { card: { type: 'card_json', data: JSON.stringify(buildProgressCard(view)) }, sequence },
      path: { card_id: cardId },
    }));
  }

  /** One call to the card API: given up after a while, and an error code in the answer counts as a failure. */
  private async call<T extends { code?: number }>(request: () => Promise<T>): Promise<T> {
    const response = await this.limited(request());
    ensureOk(response);
    return response;
  }

  private limited<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out')), this.apiTimeoutMs);
      work.then((value) => { clearTimeout(timer); resolve(value); }, (err) => { clearTimeout(timer); reject(err); });
    });
  }
}
