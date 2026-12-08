/**
 * The short forms in which a turn is described to the chat: who answered, how long it took and what
 * it used. One place, so the progress message and the footer of an answer say it the same way.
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

export interface TurnFigures {
  durationMs: number;
  usage: { inputTokens?: number; cachedTokens?: number; outputTokens?: number };
}

/**
 * `⏱19s · 📊 I27.8k(C12.2k) O528 T28.3k`.
 * I is the input including what came from the cache, C the cached part of it, O the output, T their sum.
 * Who answered is not part of it: the progress message of a long turn and /agent say that.
 */
export function runtimeFooter(turn: TurnFigures): string {
  const parts = [`⏱${compactDuration(turn.durationMs)}`];
  const { inputTokens, cachedTokens, outputTokens } = turn.usage;
  if (inputTokens !== undefined || outputTokens !== undefined) {
    const cached = cachedTokens ? `(C${compactCount(cachedTokens)})` : '';
    const tokens = [`I${inputTokens === undefined ? '?' : compactCount(inputTokens)}${cached}`, `O${outputTokens === undefined ? '?' : compactCount(outputTokens)}`];
    if (inputTokens !== undefined && outputTokens !== undefined) tokens.push(`T${compactCount(inputTokens + outputTokens)}`);
    parts.push(`📊 ${tokens.join(' ')}`);
  }
  return parts.join(' · ');
}
