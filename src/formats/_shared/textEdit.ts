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
