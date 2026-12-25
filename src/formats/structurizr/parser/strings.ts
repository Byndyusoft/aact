import type { IToken } from "chevrotain";

const linesOf = (image: string): string[] => {
  const lines = image.slice(3, -3).split(/\r?\n/u);
  if (lines.length === 1) return lines;
  if (lines[0].trim() === "") lines.shift();
  if (lines.at(-1)?.trim() === "") lines.pop();
  return lines;
};

/** The indentation every line of a `"""` block has. */
export const blockIndent = (image: string): string => {
  let indent: string | undefined;
  for (const line of linesOf(image)) {
    if (line.trim() === "") continue;
    const own = line.slice(0, line.length - line.trimStart().length);
    if (indent === undefined || own.length < indent.length) indent = own;
  }
  return indent ?? "";
};

/** The text of a `"""` block: without the lines of the quotes and the
 *  indentation of the block, as in the reference. */
export const unwrapTextBlock = (image: string): string => {
  const lines = linesOf(image);
  if (lines.length === 1 && !image.includes("\n")) return lines[0];
  const indent = blockIndent(image).length;
  return lines.map((l) => l.slice(indent)).join("\n");
};

/**
 * What an unquoted word is made of; it can't start with a quote. The
 * reference tokenizer ends a word at whitespace only, so a quote inside
 * belongs to it: `it"s`, `token"`. Here a brace ends it too, so `model{`
 * still reads as it always has. A `{…}` closed within the word belongs to
 * it: `/orders/{id}`, `${NAME}`.
 */
export const WORD_PART = String.raw`[^\s{}]|\{[^\s"{}]+\}`;

/** A `"…"` as the reference tokenizer ends it: at the first quote without
 *  a backslash in front, so `"\\"` goes on. A quote inside a word opens
 *  nothing: `it"s`. */
export const QUOTED = /(?<![^\s"{}])"(?:[^"\\\n]|\\"|\\(?!"))*"/;

/**
 * `text` as it has to be written between quotes to read back the same.
 * A backslash stays as it is: only `\"` and `\n` mean something. What has no
 * spelling is a `\` followed by `n` (reads as a line break) and one at the
 * end (would escape the quote, so a space follows it).
 */
export const escapeForQuotes = (text: string): string =>
  text
    .replaceAll('"', String.raw`\"`)
    .replaceAll(/\r\n?|\n/g, String.raw`\n`)
    .replace(/\\$/, String.raw`\ `);

/** The reference (`Tokens.get`) turns `\"` into `"` and `\n` into a line
 *  break and keeps every other backslash: `C:\temp`, `\\host`. */
const unescape = (text: string): string =>
  text.replaceAll(String.raw`\"`, '"').replaceAll(String.raw`\n`, "\n");

/** The text of a `"…"` token. One that is not closed ends with its line. */
export const unwrapStringLiteral = (image: string): string =>
  unescape(image.replace(/^"/, "").replace(/(?<!\\)"$/u, ""));

/** What a value token says: quoted string, text block or bare word. */
export const tokenText = ({ tokenType, image }: IToken): string => {
  switch (tokenType.name) {
    case "StringLiteral": {
      return unwrapStringLiteral(image);
    }
    case "TextBlock": {
      return unescape(unwrapTextBlock(image));
    }
    default: {
      return unescape(image);
    }
  }
};
