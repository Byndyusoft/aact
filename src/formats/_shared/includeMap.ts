import type { SourceLocation, SourcePosition } from "../../model";

/**
 * Local `!include`s are inlined before parsing, so the parser's offsets
 * count the expanded text, not any file on disk. Expanders emit the text
 * as pieces — one source line each, or a synthetic separator with no
 * origin — and `remapIncludedLocations` puts every `SourceLocation` back
 * into the file and position it came from. Without that, `--fix` spliced
 * edits into the entry file at expanded-text offsets and corrupted it.
 */
export interface IncludePiece {
  readonly text: string;
  /** Absolute path of the file the line came from; absent for separators. */
  readonly file?: string;
  /** UTF-16 offset of the line's first character in `file`. */
  readonly offset?: number;
  /** 1-based line number in `file`. */
  readonly line?: number;
}

interface PlacedPiece extends IncludePiece {
  /** Offset of the piece in the expanded text. */
  readonly at: number;
}

export interface ExpandedSource {
  readonly text: string;
  /** True when any line came from a file other than the entry file. */
  readonly hasIncludes: boolean;
  readonly pieces: readonly PlacedPiece[];
}

export const joinPieces = (
  entryFile: string,
  pieces: readonly IncludePiece[],
): ExpandedSource => {
  const placed: PlacedPiece[] = [];
  let at = 0;
  let hasIncludes = false;
  for (const piece of pieces) {
    if (piece.text.length === 0) continue;
    if (piece.file !== undefined && piece.file !== entryFile) {
      hasIncludes = true;
    }
    placed.push({ ...piece, at });
    at += piece.text.length;
  }
  return {
    text: placed.map((p) => p.text).join(""),
    hasIncludes,
    pieces: placed,
  };
};

const pieceAt = (
  pieces: readonly PlacedPiece[],
  offset: number,
): PlacedPiece | undefined => {
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = pieces[mid];
    if (offset < p.at) hi = mid - 1;
    else if (offset >= p.at + p.text.length) lo = mid + 1;
    else return p;
  }
  return undefined;
};

// Pieces are whole lines, so the column never changes — only the line
// number and the offset of the line's start do.
const mapPosition = (
  piece: PlacedPiece,
  pos: SourcePosition,
): SourcePosition => ({
  line: piece.line!,
  col: pos.col,
  offset: piece.offset! + (pos.offset - piece.at),
});

const remapLocation = (
  loc: SourceLocation,
  pieces: readonly PlacedPiece[],
): SourceLocation | undefined => {
  const startPiece = pieceAt(pieces, loc.start.offset);
  // `end` is exclusive: look it up through the last character it covers,
  // so a range ending at a line break stays on its own line.
  const endShift = loc.end.offset > loc.start.offset ? 1 : 0;
  const endPiece = pieceAt(pieces, loc.end.offset - endShift);
  if (
    startPiece?.file === undefined ||
    endPiece?.file === undefined ||
    // A range that starts in one file and ends in another has no
    // single-file equivalent; dropping it keeps fixes off it.
    startPiece.file !== endPiece.file
  ) {
    return undefined;
  }
  return {
    file: startPiece.file,
    start: mapPosition(startPiece, loc.start),
    end: mapPosition(endPiece, loc.end),
  };
};

const isLocation = (value: object): value is SourceLocation => {
  const v = value as Partial<SourceLocation>;
  return (
    typeof v.file === "string" &&
    typeof v.start?.offset === "number" &&
    typeof v.end?.offset === "number"
  );
};

/**
 * Returns a deep copy of `value` with every `SourceLocation` moved back
 * to its own file. A location that cannot be mapped is removed. No-op
 * when nothing was included.
 */
export const remapIncludedLocations = <T>(
  value: T,
  source: ExpandedSource,
): T => {
  if (!source.hasIncludes) return value;
  const seen = new Map<object, unknown>();
  const walk = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") return v;
    const cached = seen.get(v);
    if (cached !== undefined) return cached;
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      seen.set(v, out);
      for (const item of v) out.push(walk(item));
      return Object.isFrozen(v) ? Object.freeze(out) : out;
    }
    if (isLocation(v)) {
      const mapped = remapLocation(v, source.pieces);
      seen.set(v, mapped);
      return mapped;
    }
    const out: Record<string, unknown> = {};
    seen.set(v, out);
    for (const [key, item] of Object.entries(v)) {
      const mapped = walk(item);
      if (mapped !== undefined || item === undefined) out[key] = mapped;
    }
    return Object.isFrozen(v) ? Object.freeze(out) : out;
  };
  return walk(value) as T;
};

export interface FilePosition {
  readonly file: string;
  readonly line: number;
  readonly column: number;
}

/**
 * The file and 1-based line / column a parse error at `line:column` of
 * the expanded text points at. Parse errors carry no `SourceLocation`,
 * so `remapIncludedLocations` misses them; without this, an error inside
 * an included file was reported against the entry file.
 */
export const locateExpandedPosition = (
  entryFile: string,
  source: ExpandedSource,
  line: number,
  column: number,
): FilePosition => {
  if (!source.hasIncludes) return { file: entryFile, line, column };
  let offset = 0;
  for (let n = 1; n < line; n++) {
    const next = source.text.indexOf("\n", offset);
    if (next === -1) break;
    offset = next + 1;
  }
  const piece = pieceAt(source.pieces, offset + column - 1);
  if (piece?.file === undefined || piece.line === undefined) {
    return { file: entryFile, line, column };
  }
  return { file: piece.file, line: piece.line, column };
};

/**
 * `line:column` of a parse error for the loader's message, prefixed with
 * the included file's path when the error is not in the entry file.
 */
export const describeParseErrorAt = (
  entryFile: string,
  source: ExpandedSource,
  error: { readonly line?: number; readonly column?: number },
): string => {
  const known = knownPosition;
  if (!known(error.line) || !known(error.column)) {
    return `${known(error.line) ? error.line : "?"}:${known(error.column) ? error.column : "?"}`;
  }
  const at = locateExpandedPosition(
    entryFile,
    source,
    error.line,
    error.column,
  );
  const where = `${at.line}:${at.column}`;
  return at.file === entryFile ? where : `${at.file}:${where}`;
};

/**
 * Whether a parser-reported line / column is a real position. Chevrotain
 * marks unavailable positions (the end-of-input token) with `-1` since
 * v13 and with `NaN` before; positions themselves are 1-based.
 */
export const knownPosition = (n: number | undefined): n is number =>
  n !== undefined && Number.isFinite(n) && n >= 1;

/**
 * File, line and column of a parse error, mapped through includes; `line`
 * / `column` are absent when the parser reported none (end of input).
 */
export const parseErrorPosition = (
  entryFile: string,
  source: ExpandedSource,
  error: { readonly line?: number; readonly column?: number },
): { file: string; line?: number; column?: number } => {
  const { line, column } = error;
  if (!knownPosition(line) || !knownPosition(column)) {
    return { file: entryFile };
  }
  return locateExpandedPosition(entryFile, source, line, column);
};
