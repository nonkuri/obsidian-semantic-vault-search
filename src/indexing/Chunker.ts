// Markdown → chunks (SPEC §8.2). Pure logic, no Obsidian dependencies.

export const CHUNKER_VERSION = 1;

export interface ChunkerParams {
  maxChars: number;
  overlapChars: number;
  minChars: number;
  includeFrontmatter: boolean;
  includeTitle: boolean;
}

export const DEFAULT_CHUNKER_PARAMS: ChunkerParams = {
  maxChars: 800,
  overlapChars: 100,
  minChars: 20,
  includeFrontmatter: true,
  includeTitle: true,
};

export interface ChunkInput {
  path: string;
  content: string;
  title: string;
}

export interface ChunkOutput {
  text: string;
  embedText: string;
  headingPath: string[];
  /** 0-based line in the original file (front matter included), inclusive. */
  startLine: number;
  /** 0-based line in the original file, inclusive. */
  endLine: number;
}

// ---- code point helpers (lengths are counted in code points, not UTF-16 units) --------

function isHighSurrogate(c: number): boolean {
  return c >= 0xd800 && c <= 0xdbff;
}
function isLowSurrogate(c: number): boolean {
  return c >= 0xdc00 && c <= 0xdfff;
}

/** Number of code points in s[a, b). */
export function cpCount(s: string, a = 0, b = s.length): number {
  let n = 0;
  for (let i = a; i < b; i++) {
    const c = s.charCodeAt(i);
    if (isHighSurrogate(c) && i + 1 < b && isLowSurrogate(s.charCodeAt(i + 1))) i++;
    n++;
  }
  return n;
}

/** Offset reached by moving n code points forward from `from` (clamped to `limit`). */
function forwardCp(s: string, from: number, n: number, limit = s.length): number {
  let i = from;
  while (n > 0 && i < limit) {
    const c = s.charCodeAt(i);
    i += isHighSurrogate(c) && i + 1 < limit && isLowSurrogate(s.charCodeAt(i + 1)) ? 2 : 1;
    n--;
  }
  return i;
}

/** Offset reached by moving n code points backward from `from` (clamped to `floor`). */
function backwardCp(s: string, from: number, n: number, floor = 0): number {
  let i = from;
  while (n > 0 && i > floor) {
    const c = s.charCodeAt(i - 1);
    i -= isLowSurrogate(c) && i - 2 >= floor && isHighSurrogate(s.charCodeAt(i - 2)) ? 2 : 1;
    n--;
  }
  return i;
}

function isWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 0x3000 || c === 0xa0;
}

// ---- front matter ---------------------------------------------------------------------

interface FrontMatter {
  /** Number of lines occupied by the front matter block (0 when absent). */
  lineCount: number;
  tags: string[];
  aliases: string[];
}

function stripQuotes(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function parseInlineList(v: string): string[] {
  let t = v.trim();
  if (t === "") return [];
  if (t.startsWith("[") && t.endsWith("]")) t = t.slice(1, -1);
  return t
    .split(",")
    .map(stripQuotes)
    .filter((x) => x !== "");
}

export function parseFrontMatter(lines: string[]): FrontMatter {
  const none: FrontMatter = { lineCount: 0, tags: [], aliases: [] };
  if (lines.length === 0 || lines[0].trim() !== "---") return none;
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === "---" || t === "...") {
      end = i;
      break;
    }
  }
  if (end < 0) return none;
  const out: Record<"tags" | "aliases", string[]> = { tags: [], aliases: [] };
  let current: "tags" | "aliases" | null = null;
  for (let i = 1; i < end; i++) {
    const line = lines[i];
    const m = /^([A-Za-z_][\w-]*)\s*:(.*)$/.exec(line);
    if (m) {
      const key = m[1].toLowerCase();
      const k = key === "tags" || key === "tag" ? "tags" : key === "aliases" || key === "alias" ? "aliases" : null;
      current = k;
      if (k) out[k].push(...parseInlineList(m[2]));
      continue;
    }
    const item = /^\s*-\s+(.*)$/.exec(line);
    if (item && current) {
      const v = stripQuotes(item[1]);
      if (v) out[current].push(v);
      continue;
    }
    if (line.trim() !== "" && !/^\s/.test(line)) current = null;
  }
  const tags = out.tags.map((t) => t.replace(/^#/, "")).filter(Boolean);
  return { lineCount: end + 1, tags, aliases: out.aliases };
}

// ---- body scanning --------------------------------------------------------------------

interface Section {
  headingPath: string[];
  start: number; // offset in body
  end: number; // exclusive offset in body
}

interface Span {
  start: number;
  end: number;
}

const HEADING_RE = /^(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

interface Line {
  text: string;
  start: number; // offset in body
  end: number; // offset of the line end (excluding "\n")
  inFence: boolean; // inside (or delimiting) a fenced code block
}

function scanLines(body: string): Line[] {
  const lines: Line[] = [];
  let fence: { ch: string; len: number } | null = null;
  let pos = 0;
  const raw = body.split("\n");
  for (const text of raw) {
    const start = pos;
    const end = pos + text.length;
    pos = end + 1;
    const fm = FENCE_RE.exec(text);
    let inFence = fence !== null;
    if (fm) {
      const ch = fm[1][0];
      const len = fm[1].length;
      if (fence === null) {
        fence = { ch, len };
        inFence = true;
      } else if (ch === fence.ch && len >= fence.len && text.trim() === fm[1]) {
        fence = null;
        inFence = true;
      }
    }
    lines.push({ text, start, end, inFence });
  }
  return lines;
}

function splitSections(lines: Line[], bodyLength: number): Section[] {
  const sections: Section[] = [];
  const stack: { level: number; text: string }[] = [];
  let curStart = 0;
  let curPath: string[] = [];
  for (const line of lines) {
    if (line.inFence) continue;
    const m = HEADING_RE.exec(line.text);
    if (!m) continue;
    if (line.start > curStart) sections.push({ headingPath: curPath, start: curStart, end: line.start });
    const level = m[1].length;
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text: m[2].trim() });
    curPath = stack.map((s) => s.text);
    curStart = line.start;
  }
  if (bodyLength > curStart || sections.length === 0) sections.push({ headingPath: curPath, start: curStart, end: bodyLength });
  return sections;
}

/** Trim whitespace at both ends of body[start, end). Returns null if nothing remains. */
function trimSpan(body: string, start: number, end: number): Span | null {
  let a = start;
  let b = end;
  while (a < b && isWs(body.charCodeAt(a))) a++;
  while (b > a && isWs(body.charCodeAt(b - 1))) b--;
  return a < b ? { start: a, end: b } : null;
}

function paragraphs(lines: Line[], sec: Section): Span[] {
  const out: Span[] = [];
  let pStart = -1;
  let pEnd = -1;
  for (const line of lines) {
    if (line.end < sec.start || line.start >= sec.end) continue;
    const blank = line.text.trim() === "" && !line.inFence;
    if (blank) {
      if (pStart >= 0) out.push({ start: pStart, end: pEnd });
      pStart = -1;
    } else {
      if (pStart < 0) pStart = line.start;
      pEnd = Math.min(line.end, sec.end);
    }
  }
  if (pStart >= 0) out.push({ start: pStart, end: pEnd });
  return out;
}

const SENTENCE_END = new Set(["。", "．", "!", "?", "！", "？"]);

function sentences(body: string, span: Span): Span[] {
  const out: Span[] = [];
  let s = span.start;
  for (let i = span.start; i < span.end; i++) {
    const ch = body[i];
    let boundary = -1;
    if (ch === "\n") boundary = i + 1;
    else if (SENTENCE_END.has(ch)) boundary = i + 1;
    else if (ch === "." && (i + 1 >= span.end || isWs(body.charCodeAt(i + 1)))) boundary = i + 1;
    if (boundary > 0) {
      if (boundary > s) out.push({ start: s, end: boundary });
      s = boundary;
    }
  }
  if (span.end > s) out.push({ start: s, end: span.end });
  return out;
}

function hardSplit(body: string, span: Span, size: number): Span[] {
  const out: Span[] = [];
  let s = span.start;
  while (s < span.end) {
    const e = forwardCp(body, s, size, span.end);
    out.push({ start: s, end: e });
    s = e;
  }
  return out;
}

function units(body: string, lines: Line[], sec: Section, unitMax: number): Span[] {
  const out: Span[] = [];
  for (const p of paragraphs(lines, sec)) {
    if (cpCount(body, p.start, p.end) <= unitMax) {
      out.push(p);
      continue;
    }
    for (const s of sentences(body, p)) {
      if (cpCount(body, s.start, s.end) <= unitMax) out.push(s);
      else out.push(...hardSplit(body, s, unitMax));
    }
  }
  return out;
}

interface RawChunk extends Span {
  headingPath: string[];
}

function splitSection(body: string, lines: Line[], sec: Section, p: ChunkerParams): RawChunk[] {
  const whole = trimSpan(body, sec.start, sec.end);
  if (!whole) return [];
  if (cpCount(body, whole.start, whole.end) <= p.maxChars) return [{ ...whole, headingPath: sec.headingPath }];

  const overlap = Math.max(0, Math.min(p.overlapChars, Math.floor(p.maxChars / 2)));
  const unitMax = Math.max(1, p.maxChars - overlap);
  const us = units(body, lines, sec, unitMax);
  const out: RawChunk[] = [];
  let curStart = -1;
  let curEnd = -1;
  const emit = () => {
    const t = trimSpan(body, curStart, curEnd);
    if (t) out.push({ ...t, headingPath: sec.headingPath });
  };
  for (const u of us) {
    if (curStart < 0) {
      curStart = u.start;
      curEnd = u.end;
      continue;
    }
    if (cpCount(body, curStart, u.end) <= p.maxChars) {
      curEnd = u.end;
      continue;
    }
    emit();
    const prevStart = curStart;
    let ov = backwardCp(body, curEnd, overlap, prevStart);
    // Never exceed maxChars (gaps between units may add a few blank lines).
    const minStart = backwardCp(body, u.end, p.maxChars, 0);
    if (ov < minStart) ov = minStart;
    curStart = Math.min(ov, u.start);
    curEnd = u.end;
  }
  if (curStart >= 0) emit();
  return out;
}

// ---- main entry -----------------------------------------------------------------------

export function chunkMarkdown(input: ChunkInput, params: ChunkerParams): ChunkOutput[] {
  const allLines = input.content.replace(/\r\n?/g, "\n").split("\n");
  const fm = parseFrontMatter(allLines);
  const bodyLineOffset = fm.lineCount;
  const body = allLines.slice(fm.lineCount).join("\n");
  const lines = scanLines(body);

  const lineStarts = lines.map((l) => l.start);
  const lineOf = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + bodyLineOffset;
  };

  const tagParts: string[] = [];
  if (params.includeFrontmatter) {
    if (fm.tags.length) tagParts.push(`tags: ${fm.tags.join(", ")}`);
    if (fm.aliases.length) tagParts.push(`aliases: ${fm.aliases.join(", ")}`);
  }
  const tagsLine = tagParts.join("\n");

  let raw: RawChunk[] = [];
  for (const sec of splitSections(lines, body.length)) raw.push(...splitSection(body, lines, sec, params));

  // Merge chunks that are too short into the previous one (or the next one if first).
  if (params.minChars > 0 && raw.length > 1) {
    const merged: RawChunk[] = [];
    let carry: RawChunk | null = null; // a too-short leading chunk waiting for a successor
    for (const c of raw) {
      let cur: RawChunk = c;
      if (carry) {
        cur = { start: carry.start, end: c.end, headingPath: c.headingPath };
        carry = null;
      }
      if (cpCount(body, cur.start, cur.end) < params.minChars) {
        if (merged.length > 0) {
          const prev = merged[merged.length - 1];
          merged[merged.length - 1] = { start: prev.start, end: cur.end, headingPath: prev.headingPath };
        } else {
          carry = cur;
        }
        continue;
      }
      merged.push(cur);
    }
    if (carry) merged.push(carry);
    raw = merged;
  }

  const makeEmbed = (headingPath: string[], text: string): string =>
    [params.includeTitle ? input.title : "", headingPath.join(" > "), tagsLine, text].filter(Boolean).join("\n");

  if (raw.length === 0) {
    return [
      {
        text: "",
        embedText: [input.title, tagsLine].filter(Boolean).join("\n"),
        headingPath: [],
        startLine: 0,
        endLine: Math.max(0, allLines.length - 1),
      },
    ];
  }

  return raw.map((c) => {
    const text = body.slice(c.start, c.end);
    return {
      text,
      embedText: makeEmbed(c.headingPath, text),
      headingPath: c.headingPath,
      startLine: lineOf(c.start),
      endLine: lineOf(c.end - 1),
    };
  });
}

/** First n code points of s (used for chunk previews). */
export function previewOf(text: string, n = 200): string {
  return text.slice(0, forwardCp(text, 0, n));
}
