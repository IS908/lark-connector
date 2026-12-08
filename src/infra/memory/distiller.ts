// Ported from codex-lark-plugin v2.22.0: src/memory/distiller.ts
import type { BufferedMessage } from './buffer.js';
import { flushPrompt, profileDistillationPrompt } from './memory-prompts.js';
import { applyL1 } from './privacy-rules.js';

/**
 * The summary prompt may be this large at most. An agent takes only so much in one prompt (the
 * smallest limit among the adapters is 256 KB), and a summary run that fails is retried later with
 * an even longer conversation, so a prompt that is too large would never get through.
 */
const FLUSH_PROMPT_MAX_BYTES = 190_000;
/** Tried in turn when the conversation is too long: every turn is cut to this many characters. */
const TURN_CHAR_CAPS = [1000, 600, 300, 150];

/** The beginning and the end of a turn: what it is about and what it came to. */
function clipTurn(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const tail = Math.floor(maxChars / 3);
  return `${text.slice(0, maxChars - tail)}\n…\n${text.slice(-tail)}`;
}

function renderTurns(messages: BufferedMessage[], maxChars?: number): string {
  return messages
    .map((m) => `[${m.timestamp}] ${m.role === 'user' ? m.senderId : 'bot'}: ${maxChars === undefined ? m.text : clipTurn(m.text, maxChars)}`)
    .join('\n');
}

/**
 * Distillation Stage 1: Buffer → Episode.
 *
 * A conversation that fits is passed on word for word. One that does not is first shortened turn by
 * turn, so that every turn still has its say; only when that is not enough are the oldest turns left
 * out, and the conversation then opens with a line saying how many.
 */
export function buildFlushPrompt(chatId: string, messages: BufferedMessage[], threadId?: string): string {
  const fits = (prompt: string): boolean => Buffer.byteLength(prompt, 'utf8') <= FLUSH_PROMPT_MAX_BYTES;
  const prompt = (conversation: string): string => flushPrompt(chatId, conversation, messages.length, threadId);

  let attempt = prompt(renderTurns(messages));
  if (fits(attempt)) return attempt;
  for (const cap of TURN_CHAR_CAPS) {
    attempt = prompt(renderTurns(messages, cap));
    if (fits(attempt)) return attempt;
  }

  // Still too long at the shortest cut: keep as many of the newest turns as fit.
  const shortest = TURN_CHAR_CAPS[TURN_CHAR_CAPS.length - 1];
  const withNewest = (kept: number): string => {
    const left = messages.length - kept;
    return prompt(`[${left} earlier turns are left out: the conversation is too long to summarise in one go]\n${renderTurns(messages.slice(left), shortest)}`);
  };
  let low = 0; // fits
  let high = messages.length - 1; // may not fit
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(withNewest(mid))) low = mid;
    else high = mid - 1;
  }
  return withNewest(low);
}

/**
 * Distillation Stage 2: Episodes → Profile (tiered, v0.10.0+).
 *
 * Produces a prompt that asks the model to emit a JSON object classifying
 * distilled facts into public / private tiers. Pair with {@link parseTieredProfile}
 * to post-process the response.
 */
export function buildProfileDistillationPrompt(args: {
  userId: string;
  currentProfile: string | null;
  episodeSummaries: string[];
  chatType: 'p2p' | 'group';
  l2Rules: string;
}): string {
  return profileDistillationPrompt(args);
}

export interface TieredProfile {
  public: string[];
  private: string[];
}

/**
 * Parse the distiller's tiered JSON output and apply the L1 safety net.
 *
 * Contract:
 *  - Accepts a raw string (may contain surrounding whitespace or, if the LLM
 *    slipped up, surrounding text). Tolerates a leading ```json fence.
 *  - On successful JSON.parse with arrays `public` and `private`: applies L1.
 *    Anything marked public that matches an L1 blacklist (phone, ID,
 *    credentials, 薪资/跳槽/etc.) is forced to private — defense in depth
 *    against an LLM misclassification.
 *  - On JSON.parse failure, or when the parsed value is not an object: returns
 *    `null`. The caller must treat that as a failed distillation and leave the
 *    stored profile untouched. (The reference kept the whole raw output as one
 *    private fact, which let arbitrary model output into the profile.)
 */
export function parseTieredProfile(raw: string): TieredProfile | null {
  let payload = raw.trim();

  // Strip optional markdown code fence
  if (payload.startsWith('```')) {
    payload = payload.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    // Cannot parse — report the failure instead of storing the output.
    return null;
  }

  if (!parsed || typeof parsed !== 'object') {
    return null;
  }

  const obj = parsed as { public?: unknown; private?: unknown };
  const rawPublic = Array.isArray(obj.public) ? obj.public.map(String) : [];
  const rawPrivate = Array.isArray(obj.private) ? obj.private.map(String) : [];

  // L1 safety net — anything the LLM marked public but our L1 blacklist hits
  // gets forced into private. This protects against LLM misclassification of
  // things like credentials, tokens, or sensitive keywords appearing in a
  // group-sourced fact.
  const safePublic: string[] = [];
  const enforcedPrivate: string[] = [...rawPrivate];
  for (const fact of rawPublic) {
    if (applyL1(fact) === 'private') {
      enforcedPrivate.push(fact);
    } else {
      safePublic.push(fact);
    }
  }

  return { public: safePublic, private: enforcedPrivate };
}
