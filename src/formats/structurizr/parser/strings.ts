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

/** `text` as it has to be written between quotes to read back the same. */
export const escapeForQuotes = (text: string): string =>
  text
    .replaceAll("\\", String.raw`\\`)
    .replaceAll('"', String.raw`\"`)
    .replaceAll("\r", String.raw`\r`)
    .replaceAll("\n", String.raw`\n`);

/**
 * Unescape a `"..."` token. The reference (`Tokens.get`) only turns
 * `\"` into `"` and `\n` into a newline and keeps every other
 * backslash verbatim — `"a \ b"` and `"C:\temp"` read back unchanged.
 * aact additionally honours `\\` and `\r`, which its own writer
 * (`generate.ts`) emits for a literal backslash and a carriage return.
 */
export const unwrapStringLiteral = (image: string): string => {
  // A string that is not closed ends with its line.
  const closed = /[^\\](?:\\\\)*"$/u.test(image);
  const inner = closed ? image.slice(1, -1) : image.slice(1);
  return inner.replaceAll(/\\([\s\S])/g, (match, char: string) => {
    switch (char) {
      case "n": {
        return "\n";
      }
      case "r": {
        return "\r";
      }
      case '"':
      case "\\": {
        return char;
      }
      default: {
        return match;
      }
    }
  });
};

/** What a value token says: quoted string, text block or bare word. */
export const tokenText = ({ tokenType, image }: IToken): string => {
  switch (tokenType.name) {
    case "StringLiteral": {
      return unwrapStringLiteral(image);
    }
    case "TextBlock": {
      return unwrapTextBlock(image)
        .replaceAll(String.raw`\"`, '"')
        .replaceAll(String.raw`\n`, "\n");
    }
    default: {
      return image;
    }
  }
};
