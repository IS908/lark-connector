/**
 * What a question is searched by, and how well a stored text answers to it.
 *
 * Text written without spaces has no word boundaries to split at, so a sentence in Chinese used to be
 * one "keyword" that matched nothing. Here such a run is cut by the runtime's own word segmenter; where
 * that leaves single characters (it knows fewer compounds than people use), neighbouring ones are paired
 * up instead. The stored text is not cut at all: a term is looked for as a substring, so the two sides
 * cannot disagree about where a word ends.
 */

/** Runs of text that carry no spaces between words. */
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
const TOKEN = new RegExp(`${UNSPACED.source}|[a-z0-9]+`, 'gu');
const WORD = /[a-z0-9]+/g;

/** A question longer than this is searched by its first terms only. */
const MAX_TERMS = 64;
/** Below this share of the question, a text is taken not to be about it at all. */
const MIN_SHARE = 0.15;

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'be', 'been', 'being',
  'have', 'has', 'had', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'can', 'shall', 'to', 'of', 'in', 'for',
  'on', 'with', 'at', 'by', 'from', 'as', 'into', 'about', 'it', 'its',
  'this', 'that', 'these', 'those', 'i', 'me', 'my', 'we', 'our', 'you',
  'your', 'he', 'she', 'they', 'them', 'and', 'or', 'but', 'not', 'no',
  '什么', '怎么', '怎样', '为什么', '这个', '那个', '这些', '那些', '这样', '那样', '这里', '那里',
  '我们', '你们', '他们', '她们', '它们', '一个', '一下', '一些', '可以', '是否', '还是', '就是', '不是',
  // Words nearly every conversation contains: finding a summary by one of them finds all of them.
  '上次', '这次', '下次', '现在', '今天', '昨天', '明天', '刚才', '之前', '之后', '后来', '然后', '时候',
  '问题', '事情', '东西', '情况', '知道', '需要', '觉得', '应该', '可能', '能够', '已经', '没有',
  '因为', '所以', '但是', '如果', '怎么样', '哪个', '来着', '说的', '出来', '我想', '帮忙', '帮我', '看看',
]);

/** Single characters that say nothing on their own; a pair containing one is not a term. */
const FUNCTION_CHARS = new Set('的了吗呢吧啊么什着呀哦嗯嘛个我你他她它们这那是在和就也都很');

const segmenter: Intl.Segmenter | null = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'word' })
  : null;

function pieces(run: string): string[] {
  if (!segmenter) return [...run];
  return [...segmenter.segment(run)].map((part) => part.segment);
}

/** Terms of one run without spaces: the segmenter's words, and pairs of the characters it left single. */
function unspacedTerms(run: string): string[] {
  const terms: string[] = [];
  let singles: string[] = [];
  const flush = (): void => {
    for (let i = 0; i + 1 < singles.length; i++) {
      const a = singles[i]!;
      const b = singles[i + 1]!;
      if (!FUNCTION_CHARS.has(a) && !FUNCTION_CHARS.has(b)) terms.push(a + b);
    }
    singles = [];
  };
  for (const piece of pieces(run)) {
    if ([...piece].length === 1) {
      singles.push(piece);
      continue;
    }
    flush();
    // A word made of nothing but function characters ("我的", "这是") says as little as they do.
    if (!STOP_WORDS.has(piece) && [...piece].some((char) => !FUNCTION_CHARS.has(char))) terms.push(piece);
  }
  flush();
  return terms;
}

/** The terms a text is searched by: lower case, each once, in order of appearance. */
export function searchTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const [token] of text.toLowerCase().matchAll(TOKEN)) {
    if (UNSPACED.test(token)) {
      for (const term of unspacedTerms(token)) terms.add(term);
    } else if (token.length > 1 && !STOP_WORDS.has(token)) {
      terms.add(token);
    }
    if (terms.size >= MAX_TERMS) break;
  }
  return [...terms].slice(0, MAX_TERMS);
}

/** A stored text, made ready to be asked whether it contains a term. */
export interface SearchableText {
  has(term: string): boolean;
}

export function searchable(text: string): SearchableText {
  const lower = text.toLowerCase();
  const words = new Set(lower.match(WORD) ?? []);
  // A spaced word must match a whole word ("api" is not in "rapid"); anything else is looked for as written.
  return { has: (term) => (/^[a-z0-9]+$/.test(term) ? words.has(term) : lower.includes(term)) };
}

/**
 * For each text, how much of the question it covers: 0 when it is not about it, otherwise up to 1.
 * A term that few of the texts contain counts for more than one that most of them contain. A term
 * that none of them contains says nothing about any of them and is left out: a question is longer
 * than what it is about, and its other words must not make a text that answers it look like a miss.
 */
export function relevance(terms: string[], texts: SearchableText[]): number[] {
  if (terms.length === 0) return texts.map(() => 0);
  const hits = texts.map((text) => terms.map((term) => text.has(term)));
  const weights = terms.map((_, i) => {
    const containing = hits.reduce((n, row) => n + (row[i] ? 1 : 0), 0);
    return containing === 0 ? 0 : Math.log(1 + texts.length / (1 + containing));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  return hits.map((row) => {
    const covered = row.reduce((sum, hit, i) => sum + (hit ? weights[i]! : 0), 0);
    const share = total > 0 ? covered / total : 0;
    return share >= MIN_SHARE ? share : 0;
  });
}
