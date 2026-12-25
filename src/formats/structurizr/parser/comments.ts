import { QUOTED, WORD_PART } from "./strings";

/** The rest of a comment line — never continued by a `\` at its end. */
export const COMMENT_LINE = /^[ \t\uFEFF]*(?:\/\/|#)/;

/** Whether the line that ends at `end` goes on with the next one. */
const isContinued = (text: string, end: number): boolean => {
  const last = text[end - 1] === "\r" ? end - 2 : end - 1;
  return (
    text[last] === "\\" &&
    !COMMENT_LINE.test(text.slice(text.lastIndexOf("\n", end - 1) + 1, end))
  );
};

const isBlank = (char: string): boolean =>
  char === " " || char === "\t" || char === "\uFEFF";

/**
 * Where a word at `offset` would start a statement: at the start of a line
 * that does not continue the one before, or behind the brace of a block.
 */
export const statementStart = (
  text: string,
  offset: number,
): "line" | "brace" | undefined => {
  let i = offset - 1;
  while (i >= 0 && isBlank(text[i])) i -= 1;
  if (i < 0) return "line";
  if (text[i] === "\n") return isContinued(text, i) ? undefined : "line";
  if (text[i] === "{") return "brace";
  if (text[i] !== "}") return undefined;
  // The `}` of `/orders/{id}` ends a word.
  let k = i - 1;
  while (k >= 0 && !/[\s"{}]/u.test(text[k])) k -= 1;
  return text[k] === "{" && k < i - 1 ? undefined : "brace";
};

/**
 * The end of each block comment, by the offset of the line it starts on.
 * The reference reads line by line: such a comment ends with the first line
 * that ends in `*` + `/`, one that opens inside it has an end of its own,
 * and a commented line counts for nothing.
 */
const blockCommentEnds = (text: string): ReadonlyMap<number, number> => {
  const ends = new Map<number, number>();
  const open: number[] = [];
  let at = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    const opens = trimmed.startsWith("/*");
    const closes = trimmed.endsWith("*/");
    if (opens && !closes) open.push(at);
    if (closes && !opens && !COMMENT_LINE.test(line)) {
      const start = open.pop();
      if (start !== undefined) ends.set(start, at + line.trimEnd().length);
    }
    at += line.length + 1;
  }
  return ends;
};

/** The lexer asks once per comment, always about the same text. */
let known: { text: string; ends: ReadonlyMap<number, number> } | undefined;

const endOfBlockComment = (
  text: string,
  offset: number,
  place: "line" | "brace",
): number | undefined => {
  if (place === "line") {
    const lineEnd = text.indexOf("\n", offset);
    const line = text
      .slice(offset, lineEnd === -1 ? text.length : lineEnd)
      .trimEnd();
    if (line.endsWith("*/")) return offset + line.length;
    // Kept with this very string: comparing two equal ones reads both.
    known =
      known?.text === text
        ? { text, ends: known.ends }
        : { text, ends: blockCommentEnds(text) };
    const end = known.ends.get(text.lastIndexOf("\n", offset) + 1);
    if (end !== undefined) return end;
  }
  // Structurizr rejects the file; aact also ends the comment within a line.
  const close = text.indexOf("*/", offset + 2);
  return close === -1 ? undefined : close + 2;
};

const LINE_END = /[\r\n]/g;

export interface Comment {
  readonly kind: "line" | "block" | "unterminated";
  readonly end: number;
}

/**
 * The comment at `offset`, if there is one. `#`, `//` and `/*` start a
 * comment where a statement could start; further on they are part of a
 * word, as in `color #ff0000`.
 */
export const commentAt = (
  text: string,
  offset: number,
): Comment | undefined => {
  const isBlock = text.startsWith("/*", offset);
  if (!isBlock && text[offset] !== "#" && !text.startsWith("//", offset))
    return undefined;
  const place = statementStart(text, offset);
  if (place === undefined) return undefined;
  if (isBlock) {
    const end = endOfBlockComment(text, offset, place);
    return end === undefined
      ? { kind: "unterminated", end: text.length }
      : { kind: "block", end };
  }
  LINE_END.lastIndex = offset;
  return { kind: "line", end: LINE_END.exec(text)?.index ?? text.length };
};

/** What a comment, a `"""` block or a `"…"` may begin with. An unclosed
 *  `"""` runs to the end: giving up on each would read the rest every time.
 *  A comment does not start inside a word. */
const SPAN = new RegExp(
  [
    /(?<![^\s"{}])(?:\/\/|#|\/\*)/,
    /"""[\s\S]*?(?:"""|(?![\s\S]))/,
    // A word, for the quotes in it.
    new RegExp(String.raw`(?<![^\s"{}])(?!")(?:${WORD_PART})+`),
    new RegExp(`${QUOTED.source}?`),
  ]
    .map(({ source }) => `(?:${source})`)
    .join("|"),
  "g",
);

export interface Span {
  readonly start: number;
  readonly end: number;
  readonly isComment: boolean;
}

/** The comments, text blocks and `"…"` of `text`, in order. */
export function* quotedAndComments(text: string): Generator<Span> {
  const pattern = new RegExp(SPAN);
  for (
    let match = pattern.exec(text);
    match !== null;
    match = pattern.exec(text)
  ) {
    const start = match.index;
    if (match[0].startsWith('"')) {
      yield { start, end: pattern.lastIndex, isComment: false };
      continue;
    }
    const comment = commentAt(text, start);
    if (!comment) continue;
    pattern.lastIndex = comment.end;
    yield { start, end: comment.end, isComment: true };
  }
}
