import { fc } from "@fast-check/vitest";

/**
 * Text people do write in diagrams and every format has a rule for: quotes,
 * escapes, `$` of Compose and Structurizr constants, `#` and `//` comments,
 * separators of tags and arguments, braces, letters outside ASCII.
 */
const PIECES = [
  "Orders",
  "x",
  "C#",
  "C++",
  "Ж",
  "é",
  "😀",
  '"',
  "'",
  "\\",
  String.raw`\n`,
  "$",
  "$$",
  "${NAME}",
  "$x",
  "%",
  "%date()",
  "#",
  "//",
  "/*",
  "*/",
  "(",
  ")",
  "{",
  "}",
  "[",
  "]",
  ",",
  "+",
  "=",
  "->",
  ":",
  "@",
  "~",
  "*",
  "&",
  "<",
  ">",
  "|",
  "!",
  "`",
] as const;

/** Not empty, without spaces at the ends: no format keeps those. */
export const hardText: fc.Arbitrary<string> = fc
  .array(fc.constantFrom(...PIECES, " "), { minLength: 1, maxLength: 6 })
  .map((pieces) => pieces.join("").trim())
  .filter((text) => text !== "");

/** A comma separates tags in every format. */
export const hardTag: fc.Arbitrary<string> = hardText
  .map((text) => text.replaceAll(",", "").trim())
  .filter((text) => text !== "");

/**
 * Quotes that are not part of a string to PlantUML, whose strings have no
 * escapes: `"a \"b\""` ends at the second quote, and the macro call fails.
 */
export const strayQuotes = (puml: string): string[] =>
  puml
    .replaceAll(/"[^"\n]*"|'[^'\n]*'/g, "")
    .split("\n")
    .filter((line) => /["']/.test(line));
