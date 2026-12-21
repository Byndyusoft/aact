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
