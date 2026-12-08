/**
 * The short forms in which a turn is described: who answered and how long it took, for the chat, and
 * what it used, for the log. One place, so the progress message and the footers say it the same way.
 */

/** The agent and the model the way they are typed in a switch: `agent:model`, or just `agent` on its default model. */
export function agentLabel(agentId: string, model: string | null | undefined): string {
  return model ? `${agentId}:${model}` : agentId;
}

/** 528, 27.8k, 4.5M. */
export function compactCount(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 999_950) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/** 19s, 2m05s, 1h02m. */
export function compactDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const two = (n: number): string => String(n).padStart(2, '0');
  if (minutes < 60) return `${minutes}m${two(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h${two(minutes % 60)}m`;
}

export interface TurnTokens {
  /** The tokens used as the CLI reports them, summed over every model call (for some CLIs over the whole conversation): for the log. */
  inputTokens?: number; cachedTokens?: number; outputTokens?: number;
  /** What the conversation holds after the turn, and how much its model can hold: for the chat. */
  contextTokens?: number; contextWindow?: number;
}

/**
 * `📊 20.1k (2%)`: what the conversation holds after the turn, and its share of the model's window when
 * the agent says how large that is. It is there to tell when a conversation is worth compacting or
 * starting over — which the tokens a turn used do not: they count the conversation once per model call.
 * Null when the agent does not say what the conversation holds.
 */
export function contextLabel(usage: TurnTokens): string | null {
  if (usage.contextTokens === undefined) return null;
  const size = `📊 ${compactCount(usage.contextTokens)}`;
  if (!usage.contextWindow) return size;
  const percent = Math.round((usage.contextTokens / usage.contextWindow) * 100);
  return `${size} (${percent < 1 ? '<1' : Math.min(percent, 100)}%)`;
}

export interface TurnFigures {
  agentId: string;
  /** The model the agent named for this turn, else the one it was asked to use; null when neither is known. */
  model: string | null;
  durationMs: number;
  usage: TurnTokens;
}

/** `agent:model · ⏱19s · 📊 20.1k (2%)`: who answered, how long it took, and what the conversation now holds. */
export function runtimeFooter(turn: TurnFigures): string {
  const context = contextLabel(turn.usage);
  return [agentLabel(turn.agentId, turn.model), `⏱${compactDuration(turn.durationMs)}`, ...(context ? [context] : [])].join(' · ');
}

/** `in=27800 cached=12200 out=528 ctx=20073 window=1000000`, for the log. */
export function usageDetail(usage: TurnTokens): string {
  return `in=${usage.inputTokens ?? '?'} cached=${usage.cachedTokens ?? '?'} out=${usage.outputTokens ?? '?'} ctx=${usage.contextTokens ?? '?'} window=${usage.contextWindow ?? '?'}`;
}
