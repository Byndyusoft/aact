import type { SourceLocation, SourcePosition } from "../../model";

/** 1-based line/col of a UTF-16 `offset` in `source`. */
const positionAt = (source: string, offset: number): SourcePosition => {
  const before = source.slice(0, offset);
  const lineStart = before.lastIndexOf("\n") + 1;
  return {
    line: before.split("\n").length,
    col: offset - lineStart + 1,
    offset,
  };
};

/** Replace `source[start, end)` of `file` with `content`. */
export const textEdit = (
  file: string,
  source: string,
  start: number,
  end: number,
  content: string,
): { readonly range: SourceLocation; readonly content: string } => ({
  range: {
    file,
    start: positionAt(source, start),
    end: positionAt(source, end),
  },
  content,
});

/** Leading whitespace of the line that contains `offset`. */
export const lineIndent = (source: string, offset: number): string => {
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart, offset))?.[0] ?? "";
};

/**
 * Offsets (relative to `text`) of the characters `predicate` accepts,
 * skipping everything inside `"…"` strings. `escapes` says whether a
 * backslash escapes the next character inside a string, or only a quote.
 */
export const offsetsOutsideQuotes = (
  text: string,
  escapes: boolean | "quote",
): number[] => {
  const out: number[] = [];
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\" && escapes) {
        if (escapes === true || text[i + 1] === '"') i++;
      } else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else out.push(i);
  }
  return out;
};
