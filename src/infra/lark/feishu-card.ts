// Ported from codex-lark-plugin v2.22.0: src/feishu-card.ts
/**
 * Feishu Reply Card builder.
 *
 * Converts plain markdown text into Feishu CardKit Schema 2.0 card JSON.
 * - Optimizes markdown for Feishu's card renderer
 * - Keeps generated cards body-only so they read like rich Markdown messages
 * - Splits long text safely around fenced code blocks
 * - Splits oversized cards into multiple cards
 * - Added for lark-connector: puts images the answer names by a local path where they were written
 *
 * Ported and simplified from happyclaw/src/feishu-streaming-card.ts.
 * Streaming / interrupt / auxiliary state features are intentionally excluded
 * because the MCP reply flow delivers complete text atomically.
 */

// Per-markdown-element character limit
const CARD_MD_LIMIT = 4000;
// Per-card total size safety limit (Feishu hard limit is ~30 KB)
const CARD_SIZE_LIMIT = 25 * 1024;
// Per-card element count safety limit
const CARD_ELEMENT_LIMIT = 45;
// Feishu refuses a card with more than 5 table components (230099, ErrCode 11310).
const CARD_TABLE_LIMIT = 5;
const TABLE_MAX_COLUMNS = 10;
const TABLE_MAX_ROWS = 30;
const TABLE_CELL_LIMIT = 160;
const TABLE_HEADER_LIMIT = 64;

const HEADING_RE = /^#{1,6}\s+\S/m;
const CODE_FENCE_RE = /^\s*```/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]\s+|\d+[.)]\s+)\S/m;
const STRUCTURED_SECTION_RE = /^\s*(?:#{1,6}\s+|\*\*)?(建议|推荐|风险|操作|触发条件|适用场景|下一步|结论|Action|Actions|Risk|Risks|Recommendation|Recommendations|Next steps?)(?:\*\*)?\s*(?:[:：]|$)/gim;

/**
 * Decide whether a reply text needs Feishu's richer v2 card renderer.
 *
 * Keep this bridge-layer policy conservative: short confirmations and normal
 * prose stay copyable text, while formatting that Feishu text messages cannot
 * render well is upgraded automatically unless the caller forces format="text".
 */
export function needsCard(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (HEADING_RE.test(trimmed)) return true;
  if (CODE_FENCE_RE.test(trimmed)) return true;
  if (hasMarkdownTable(trimmed)) return true;
  if (countListItems(trimmed) >= 2) return true;
  if (hasStructuredSections(trimmed)) return true;
  return false;
}

/** Backward-compatible alias for older call sites and smoke checks. */
export function shouldUseCard(text: string): boolean {
  return needsCard(text);
}

/**
 * Build one or more Schema 2.0 card JSON objects from raw markdown text.
 * Returns at least one card. Oversized content is split across multiple
 * cards bounded by CARD_ELEMENT_LIMIT, CARD_SIZE_LIMIT and CARD_TABLE_LIMIT.
 */
export function buildCards(
  text: string,
  opts?: { footer?: string; actions?: CardActionButton[]; images?: CardImages }
): object[] {
  const { elements } = buildCardContent(text, opts?.images);
  const metadataElements: Element[] = [
    ...(opts?.actions ?? []).map(cardActionButton),
    ...(opts?.footer
      ? [{ tag: 'markdown', content: opts.footer, text_size: 'notation' }]
      : []),
  ];

  // Pack elements into one or more cards, bounded by count and total size
  const cards: object[] = [];
  let batch: Element[] = [];
  let batchSize = 0;
  let batchTables = 0;

  const flush = () => {
    if (batch.length === 0) return;
    cards.push(buildSchema2Card(batch));
    batch = [];
    batchSize = 0;
    batchTables = 0;
  };

  for (const el of elements) {
    const elJson = JSON.stringify(el);
    const isTable = el.tag === 'table' && elJson.length <= CARD_SIZE_LIMIT;
    if (isTable && batchTables >= CARD_TABLE_LIMIT) {
      // The text right before a table is usually its heading or lead-in:
      // take it along to the next card instead of leaving it behind.
      const last = batch[batch.length - 1];
      const leadIn = batch.length > 1 && last.tag === 'markdown' ? batch.pop() : undefined;
      if (leadIn) batchSize -= JSON.stringify(leadIn).length;
      flush();
      if (leadIn) {
        batch.push(leadIn);
        batchSize += JSON.stringify(leadIn).length;
      }
    }
    if (
      batch.length > 0 &&
      (batch.length >= CARD_ELEMENT_LIMIT ||
        batchSize + elJson.length > CARD_SIZE_LIMIT)
    ) {
      flush();
    }
    // Hard-truncate a single oversized element to stay within size budget.
    if (elJson.length > CARD_SIZE_LIMIT) {
      if (typeof el.content === 'string') {
        const content = el.content.slice(0, CARD_SIZE_LIMIT - 200) + '\n...';
        batch.push({ ...el, content });
        batchSize += CARD_SIZE_LIMIT - 200;
      } else {
        batch.push({
          tag: 'markdown',
          content: '_Table omitted because it exceeded the Feishu card size limit._',
        });
        batchSize += 96;
      }
    } else {
      batch.push(el);
      batchSize += elJson.length;
      // Counted here, after any flush above, so a table that opens a new card is counted in it.
      if (isTable) batchTables++;
    }
  }
  if (metadataElements.length > 0) {
    const metadataSize = metadataElements.reduce(
      (total, element) => total + JSON.stringify(element).length,
      0,
    );
    if (
      batch.length > 0
      && (
        batch.length + metadataElements.length > CARD_ELEMENT_LIMIT
        || batchSize + metadataSize > CARD_SIZE_LIMIT
      )
    ) {
      flush();
    }
    batch.push(...metadataElements);
    batchSize += metadataSize;
  }
  flush();

  if (cards.length === 0) {
    cards.push(buildSchema2Card([{ tag: 'markdown', content: '...' }]));
  }

  return cards;
}

export interface CardActionButton {
  text: string;
  value: Record<string, unknown>;
  type?: 'default' | 'primary' | 'danger';
}

function cardActionButton(action: CardActionButton): Element {
  return {
    tag: 'button',
    text: { tag: 'plain_text', content: action.text },
    type: action.type ?? 'default',
    behaviors: [{ type: 'callback', value: action.value }],
  };
}

// ─── Images Written In The Answer ────────────────────────────
// Added for lark-connector.

/**
 * What stands for the images an answer names by something other than a Feishu image key, keyed by what
 * was written between the parentheses of `![alt](...)`: the image key after upload, or null for an image
 * that could not be sent. An image that is not in the map is left to the Markdown optimizer, which drops it.
 */
export type CardImages = ReadonlyMap<string, string | null>;

interface ImageRef {
  start: number;
  end: number;
  alt: string;
  target: string;
}

/** `![alt](target)` and `![alt](<target with spaces>)`. */
const IMAGE_REF_RE = /!\[([^\]]*)\]\((?:<([^<>\n]+)>|([^)\s]+))\)/g;
/** What starts a list item or a quote, with nothing after it. */
const BARE_LINE_MARKER_RE = /^\s*(?:[-*+>]|\d+[.)])\s*$/;
/** `https:`, `data:` and the like: not a file on this machine. */
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/** The images one line of Markdown names that are neither Feishu image keys nor URLs. Inline code is skipped. */
function localImageRefs(line: string): ImageRef[] {
  if (!line.includes('![')) return [];
  const refs: ImageRef[] = [];
  for (const match of line.matchAll(IMAGE_REF_RE)) {
    const target = match[2] ?? match[3];
    if (target.startsWith('img_') || URL_SCHEME_RE.test(target)) continue;
    // An odd number of backticks before it: the image is written inside inline code and is meant to be read, not shown.
    if ((line.slice(0, match.index).split('`').length - 1) % 2 === 1) continue;
    refs.push({ start: match.index, end: match.index + match[0].length, alt: match[1].trim(), target });
  }
  return refs;
}

/**
 * The local files an answer names as images, as written and in order, each once. Only what `buildCards`
 * would put in a card as an image is listed: not what is inside a code block, inline code or a table.
 */
export function localImageTargets(text: string): string[] {
  const targets = new Set<string>();
  splitMarkdownAndTables(text.trim(), undefined, (target) => targets.add(target));
  return [...targets];
}

function imageElement(imageKey: string, alt: string): Element {
  return {
    tag: 'img',
    img_key: imageKey,
    alt: { tag: 'plain_text', content: alt },
    // The whole picture at the width of the card: a chart must not be cropped.
    scale_type: 'fit_horizontal',
    preview: true,
  };
}

/** What an image is called in text: its caption, else the name of its file. Never the directory it lies in. */
function imageName(ref: ImageRef): string {
  return ref.alt || ref.target.split(/[\\/]/).pop() || ref.target;
}

/** What stays in the text where an image could not be sent. */
function missingImageNote(ref: ImageRef): string {
  return `_[图片未能发送：${imageName(ref)}]_`;
}

/**
 * The answer as plain text, for when no card can show its pictures. Each image `images` knows is named
 * where it was written, by its caption: the text that goes out never says where a file lies on this
 * machine. What stands in a code block is the answer's own text and is left as written.
 */
export function withImagesNamed(text: string, images: CardImages): string {
  let inFence = false;
  return text.split('\n').map((line) => {
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    let named = '';
    let from = 0;
    for (const ref of localImageRefs(line)) {
      const imageKey = images.get(ref.target);
      if (imageKey === undefined) continue;
      named += line.slice(from, ref.start) + (imageKey === null ? `[图片未能发送：${imageName(ref)}]` : `[图片：${imageName(ref)}]`);
      from = ref.end;
    }
    return named + line.slice(from);
  }).join('\n');
}

// ─── Markdown Style Optimizer ─────────────────────────────────
// Ported from happyclaw/src/feishu-markdown-style.ts (MIT).

/** Strip `![alt](value)` where value is not a valid Feishu image key. */
const IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
function stripInvalidImageKeys(text: string): string {
  if (!text.includes('![')) return text;
  return text.replace(IMAGE_RE, (fullMatch, _alt, value) => {
    if (value.startsWith('img_')) return fullMatch;
    return '';
  });
}

function _optimizeMarkdownStyle(text: string, cardVersion = 2): string {
  // 1. Extract code blocks, protect with placeholders
  const MARK = '___CB_';
  const codeBlocks: string[] = [];
  let r = text.replace(/```[\s\S]*?```/g, (m) => {
    return `${MARK}${codeBlocks.push(m) - 1}___`;
  });

  // 2. Heading demotion (only if source has H1~H3)
  const hasH1toH3 = /^#{1,3} /m.test(text);
  if (hasH1toH3) {
    r = r.replace(/^#{2,6} (.+)$/gm, '##### $1');
    r = r.replace(/^# (.+)$/gm, '#### $1');
  }

  if (cardVersion >= 2) {
    // 3. Consecutive heading spacing
    r = r.replace(/^(#{4,5} .+)\n{1,2}(#{4,5} )/gm, '$1\n<br>\n$2');
    // 4. Table spacing
    r = r.replace(/^([^|\n].*)\n(\|.+\|)/gm, '$1\n\n$2');
    r = r.replace(/\n\n((?:\|.+\|[^\S\n]*\n?)+)/g, '\n\n<br>\n\n$1');
    r = r.replace(/((?:^\|.+\|[^\S\n]*\n?)+)/gm, '$1\n<br>\n');
    r = r.replace(/^((?!#{4,5} )(?!\*\*).+)\n\n(<br>)\n\n(\|)/gm, '$1\n$2\n$3');
    r = r.replace(/^(\*\*.+)\n\n(<br>)\n\n(\|)/gm, '$1\n$2\n\n$3');
    r = r.replace(/(\|[^\n]*\n)\n(<br>\n)((?!#{4,5} )(?!\*\*))/gm, '$1$2$3');
    // 5. Restore code blocks with <br> wrapping
    codeBlocks.forEach((block, i) => {
      // Changed for lark-connector: a function, so that `$'`, `$&` and `$$` in the code are not read as patterns.
      r = r.replace(`${MARK}${i}___`, () => `\n<br>\n${block}\n<br>\n`);
    });
  } else {
    // 5. Restore code blocks without <br>
    codeBlocks.forEach((block, i) => {
      r = r.replace(`${MARK}${i}___`, () => block);
    });
  }

  // 6. Compress excessive blank lines (3+ → 2)
  r = r.replace(/\n{3,}/g, '\n\n');

  return r;
}

/**
 * Optimize markdown for Feishu card rendering (Schema 2.0 by default).
 * Wraps the internal implementation so a bad input silently returns the raw
 * text instead of crashing the reply pipeline.
 */
function optimizeMarkdownStyle(text: string, cardVersion = 2): string {
  try {
    const r = _optimizeMarkdownStyle(text, cardVersion);
    return stripInvalidImageKeys(r);
  } catch {
    return text;
  }
}

// ─── Card Upgrade Detection ──────────────────────────────────

function stripFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?```/g, '');
}

function countListItems(text: string): number {
  return stripFencedCodeBlocks(text)
    .split('\n')
    .filter((line) => LIST_ITEM_RE.test(line))
    .length;
}

function hasStructuredSections(text: string): boolean {
  const names = new Set<string>();
  for (const match of stripFencedCodeBlocks(text).matchAll(STRUCTURED_SECTION_RE)) {
    names.add(match[1].toLowerCase());
  }
  return names.size >= 2;
}

function hasMarkdownTable(text: string): boolean {
  const lines = stripFencedCodeBlocks(text).split('\n');
  for (let i = 0; i < lines.length - 1; i++) {
    if (isMarkdownTableRow(lines[i]) && isMarkdownTableSeparator(lines[i + 1])) {
      return true;
    }
  }
  return false;
}

// ─── Code-Block-Safe Splitting ───────────────────────────────

interface CodeBlockRange {
  open: number;
  close: number;
  lang: string;
}

/** Scan text for fenced code block ranges (``` ... ```). */
function findCodeBlockRanges(text: string): CodeBlockRange[] {
  const ranges: CodeBlockRange[] = [];
  const regex = /^```(\w*)\s*$/gm;
  let match: RegExpExecArray | null;
  let openMatch: RegExpExecArray | null = null;
  let openLang = '';

  while ((match = regex.exec(text)) !== null) {
    if (!openMatch) {
      openMatch = match;
      openLang = match[1] || '';
    } else {
      ranges.push({
        open: openMatch.index,
        close: match.index + match[0].length,
        lang: openLang,
      });
      openMatch = null;
      openLang = '';
    }
  }

  // Unclosed code block — treat from open to end of text
  if (openMatch) {
    ranges.push({
      open: openMatch.index,
      close: text.length,
      lang: openLang,
    });
  }

  return ranges;
}

function findContainingBlock(
  pos: number,
  ranges: CodeBlockRange[]
): CodeBlockRange | null {
  for (const r of ranges) {
    if (pos > r.open && pos < r.close) return r;
  }
  return null;
}

function retreatFromSplitMention(text: string, splitAt: number, maxLen: number): number {
  const open = text.lastIndexOf('<at ', splitAt);
  if (open < maxLen * 0.3 || open >= splitAt) return splitAt;
  const close = text.indexOf('</at>', open + 4);
  if (close < 0 || splitAt >= close + 5 || close + 5 - open > 256) return splitAt;
  return open;
}

/**
 * Split text into chunks of at most `maxLen` characters, preferring
 * paragraph/line boundaries and never truncating a fenced code block
 * without properly closing/reopening it.
 */
function splitCodeBlockSafe(text: string, maxLen: number): string[] {
  if (text.length <= maxLen) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > maxLen) {
    const ranges = findCodeBlockRanges(remaining);

    let idx = remaining.lastIndexOf('\n\n', maxLen);
    if (idx < maxLen * 0.3) idx = remaining.lastIndexOf('\n', maxLen);
    if (idx < maxLen * 0.3) idx = maxLen;
    idx = retreatFromSplitMention(remaining, idx, maxLen);

    const block = findContainingBlock(idx, ranges);

    if (block) {
      if (block.open > 0 && block.open > maxLen * 0.3) {
        const retreatIdx = remaining.lastIndexOf('\n', block.open);
        idx = retreatIdx > maxLen * 0.3 ? retreatIdx : block.open;
        chunks.push(remaining.slice(0, idx).trimEnd());
        remaining = remaining.slice(idx).replace(/^\n+/, '');
      } else {
        const chunk = remaining.slice(0, idx).trimEnd() + '\n```';
        chunks.push(chunk);
        const reopener = '```' + block.lang + '\n';
        remaining = reopener + remaining.slice(idx).replace(/^\n/, '');
      }
    } else {
      chunks.push(remaining.slice(0, idx).trimEnd());
      remaining = remaining.slice(idx).replace(/^\n+/, '');
    }
  }

  if (remaining) chunks.push(remaining);
  return chunks;
}

// ─── Card Content & Assembly ─────────────────────────────────

type Element = Record<string, unknown>;

interface CardContentResult {
  elements: Element[];
}

/**
 * Build content elements for a single card:
 * - Optimizes markdown
 * - Converts Markdown tables into v2 card table elements
 * - Puts an image element where the text names an image that `images` has a key for
 * - Splits markdown into ≤ CARD_MD_LIMIT chunks (code-block-safe)
 * - Returns at least one element
 */
function buildCardContent(text: string, images?: CardImages): CardContentResult {
  const rawContent = text.trim();
  const elements: Element[] = [];

  for (const segment of splitMarkdownAndTables(rawContent, images)) {
    if (segment.type !== 'markdown') {
      elements.push(segment.element);
      continue;
    }
    appendMarkdownElements(elements, segment.content);
  }

  if (elements.length === 0) {
    elements.push({ tag: 'markdown', content: text.trim() || '...' });
  }

  return { elements };
}

type CardSegment =
  | { type: 'markdown'; content: string }
  | { type: 'table'; element: Element }
  | { type: 'image'; element: Element };

function splitMarkdownAndTables(
  text: string,
  images?: CardImages,
  onLocalImage?: (target: string) => void,
): CardSegment[] {
  const lines = text.split('\n');
  const segments: CardSegment[] = [];
  let markdownLines: string[] = [];
  let inFence = false;

  const flushMarkdown = () => {
    const content = markdownLines.join('\n').trim();
    if (content) segments.push({ type: 'markdown', content });
    markdownLines = [];
  };

  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (/^\s*```/.test(line.trim())) {
      inFence = !inFence;
      markdownLines.push(line);
      i++;
      continue;
    }

    if (
      !inFence &&
      i < lines.length - 1 &&
      isMarkdownTableRow(lines[i]) &&
      isMarkdownTableSeparator(lines[i + 1])
    ) {
      const tableLines = [lines[i], lines[i + 1]];
      let j = i + 2;
      while (j < lines.length && isMarkdownTableRow(lines[j])) {
        tableLines.push(lines[j]);
        j++;
      }

      const tableElement = markdownTableToElement(tableLines);
      if (tableElement) {
        flushMarkdown();
        segments.push({ type: 'table', element: tableElement });
      } else {
        markdownLines.push(...tableLines);
      }
      i = j;
      continue;
    }

    const refs = inFence ? [] : localImageRefs(line);
    if (refs.length > 0) {
      // The line is cut at each image there is something to show for; the text around it stays text.
      let pending = '';
      let from = 0;
      let cut = false;
      for (const ref of refs) {
        onLocalImage?.(ref.target);
        const imageKey = images?.get(ref.target);
        if (imageKey === undefined) continue;
        pending += line.slice(from, ref.start);
        from = ref.end;
        cut = true;
        if (imageKey === null) {
          pending += missingImageNote(ref);
          continue;
        }
        // A list marker or quote mark with nothing after it would show as an empty bullet above the picture.
        if (pending.trim() && !BARE_LINE_MARKER_RE.test(pending)) markdownLines.push(pending);
        pending = '';
        flushMarkdown();
        segments.push({ type: 'image', element: imageElement(imageKey, ref.alt) });
      }
      if (cut) {
        pending += line.slice(from);
        if (pending.trim()) markdownLines.push(pending);
        i++;
        continue;
      }
    }

    markdownLines.push(line);
    i++;
  }

  flushMarkdown();
  return segments;
}

function appendMarkdownElements(elements: Element[], rawMarkdown: string): void {
  const contentToRender = optimizeMarkdownStyle(rawMarkdown, 2).trim();
  if (!contentToRender) return;
  if (contentToRender.length > CARD_MD_LIMIT) {
    for (const chunk of splitCodeBlockSafe(contentToRender, CARD_MD_LIMIT)) {
      elements.push({ tag: 'markdown', content: chunk });
    }
    return;
  }
  elements.push({ tag: 'markdown', content: contentToRender });
}

function isMarkdownTableRow(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && splitMarkdownTableRow(trimmed).length >= 2;
}

function isMarkdownTableSeparator(line: string): boolean {
  if (!isMarkdownTableRow(line)) return false;
  const cells = splitMarkdownTableRow(line);
  return cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.replace(/\s+/g, '')));
}

function splitMarkdownTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function truncateCell(value: string, limit: number): string {
  if (value.length <= limit) return value;
  return value.slice(0, Math.max(0, limit - 3)) + '...';
}

function cleanTableCell(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function markdownTableToElement(lines: string[]): Element | null {
  const headers = splitMarkdownTableRow(lines[0]).slice(0, TABLE_MAX_COLUMNS);
  if (headers.length < 2 || !isMarkdownTableSeparator(lines[1])) return null;

  const columns = headers.map((header, index) => ({
    name: `c${index}`,
    display_name: truncateCell(cleanTableCell(header) || `Column ${index + 1}`, TABLE_HEADER_LIMIT),
    data_type: 'text',
    horizontal_align: 'left',
    width: 'auto',
  }));

  const rows = lines
    .slice(2, TABLE_MAX_ROWS + 2)
    .map((line) => splitMarkdownTableRow(line))
    .filter((cells) => cells.some((cell) => cell.trim()))
    .map((cells) => {
      const row: Record<string, string> = {};
      columns.forEach((column, index) => {
        row[column.name] = truncateCell(cleanTableCell(cells[index] ?? ''), TABLE_CELL_LIMIT);
      });
      return row;
    });

  if (rows.length === 0) return null;

  return {
    tag: 'table',
    page_size: 10,
    row_height: 'low',
    header_style: {
      text_align: 'left',
      text_size: 'normal_v2',
      background_style: 'grey',
      text_color: 'default',
      bold: true,
      lines: 1,
    },
    columns,
    rows,
  };
}

/**
 * Assemble an aitask-style body-only Schema 2.0 (CardKit) card JSON object.
 * No header/template is generated; rich text lives directly in body.elements.
 */
function buildSchema2Card(elements: Element[]): object {
  return {
    schema: '2.0',
    config: {
      width_mode: 'fill',
    },
    body: { elements },
  };
}
