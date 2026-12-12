import type { ILexingError, IToken } from "chevrotain";

import type { SourceLocation } from "../../../model";

/**
 * The DSL is rewritten before lexing — `\`-newline continuations are
 * joined and `${NAME}` substitutions expanded — so the lexer's offsets
 * count the rewritten text. `RewrittenSource` remembers which original
 * span every rewritten span came from, and the `remap*` helpers move
 * token and range positions back onto the original text. Without that
 * every location after a rewrite drifted, and `--fix` spliced edits
 * into the wrong place.
 */
export interface Replacement {
  /** UTF-16 offset in the original text (inclusive). */
  readonly start: number;
  /** UTF-16 offset in the original text (exclusive). */
  readonly end: number;
  readonly text: string;
}

interface Segment {
  /** Start in the rewritten text. */
  readonly r: number;
  readonly rLen: number;
  /** Start in the original text. */
  readonly o: number;
  readonly oLen: number;
  /** Verbatim copy: offsets inside map one-to-one. */
  readonly copy: boolean;
}

export interface RewrittenSource {
  readonly text: string;
  /** Maps rewritten positions back to the original; `undefined` when
   *  nothing was rewritten (positions already match). */
  readonly map?: PositionMap;
}

interface PositionMap {
  readonly segments: readonly Segment[];
  readonly lineStarts: readonly number[];
  readonly originalLength: number;
}

/** Apply sorted, non-overlapping `replacements` to `original`. */
export const rewrite = (
  original: string,
  replacements: readonly Replacement[],
): RewrittenSource => {
  if (replacements.length === 0) return { text: original };
  const segments: Segment[] = [];
  const parts: string[] = [];
  let r = 0;
  let o = 0;
  const push = (text: string, oLen: number, copy: boolean): void => {
    if (text.length > 0) {
      segments.push({ r, rLen: text.length, o, oLen, copy });
      parts.push(text);
    }
    r += text.length;
    o += oLen;
  };
  for (const rep of replacements) {
    push(original.slice(o, rep.start), rep.start - o, true);
    push(rep.text, rep.end - rep.start, false);
  }
  push(original.slice(o), original.length - o, true);
  return {
    text: parts.join(""),
    map: {
      segments,
      lineStarts: computeLineStarts(original),
      originalLength: original.length,
    },
  };
};

// Line terminators match chevrotain's default: `\n`, `\r\n`, lone `\r`.
const computeLineStarts = (text: string): number[] => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.codePointAt(i);
    const isBreak = ch === 10 || (ch === 13 && text.codePointAt(i + 1) !== 10);
    if (isBreak) starts.push(i + 1);
  }
  return starts;
};

const segmentAt = (map: PositionMap, r: number): Segment | undefined => {
  const { segments } = map;
  let lo = 0;
  let hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const s = segments[mid];
    if (r < s.r) hi = mid - 1;
    else if (r >= s.r + s.rLen) lo = mid + 1;
    else return s;
  }
  return undefined;
};

/** Original offset of the character at rewritten offset `r`. A
 *  position inside a replacement maps to the replacement's start. */
const mapStart = (map: PositionMap, r: number): number => {
  const s = segmentAt(map, r);
  if (s === undefined) return map.originalLength;
  return s.copy ? s.o + (r - s.r) : s.o;
};

/** Original offset for an exclusive end `r`. An end inside a
 *  replacement maps to the replacement's end, so a token that came
 *  from `${NAME}` covers the whole `${NAME}` in the original. */
const mapEnd = (map: PositionMap, r: number): number => {
  if (r <= 0) return 0;
  const s = segmentAt(map, r - 1);
  if (s === undefined) return map.originalLength;
  return s.copy ? s.o + (r - s.r) : s.o + s.oLen;
};

const lineCol = (
  map: PositionMap,
  offset: number,
): { line: number; col: number } => {
  const { lineStarts } = map;
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, col: offset - lineStarts[lo] + 1 };
};

/** Copies of `tokens` with every position moved to the original text.
 *  Images are kept — they hold the rewritten (substituted) values. */
export const remapTokens = (
  tokens: readonly IToken[],
  source: RewrittenSource,
): IToken[] => {
  const { map } = source;
  if (map === undefined) return [...tokens];
  return tokens.map((t) => {
    const start = mapStart(map, t.startOffset);
    const last = Math.max(start, mapEnd(map, (t.endOffset ?? 0) + 1) - 1);
    const s = lineCol(map, start);
    const e = lineCol(map, last);
    return {
      ...t,
      startOffset: start,
      startLine: s.line,
      startColumn: s.col,
      endOffset: last,
      endLine: e.line,
      endColumn: e.col,
    };
  });
};

/** `range` (start inclusive, end exclusive) moved to the original. */
export const remapRange = (
  range: SourceLocation,
  source: RewrittenSource,
): SourceLocation => {
  const { map } = source;
  if (map === undefined) return range;
  const start = mapStart(map, range.start.offset);
  const end = Math.max(start, mapEnd(map, range.end.offset));
  const s = lineCol(map, start);
  const last = lineCol(map, Math.max(start, end - 1));
  return {
    file: range.file,
    start: { ...s, offset: start },
    end: { line: last.line, col: last.col + 1, offset: end },
  };
};

export const remapLexError = (
  err: ILexingError,
  source: RewrittenSource,
): ILexingError => {
  const { map } = source;
  if (map === undefined) return err;
  const offset = mapStart(map, err.offset);
  const { line, col } = lineCol(map, offset);
  return { ...err, offset, line, column: col };
};
