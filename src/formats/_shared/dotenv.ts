import { interpolate, substitute } from "./interpolate";

/**
 * A `.env` file as Docker Compose reads it: `KEY=value`, `KEY: value`,
 * `export KEY=value`; `#` starts a comment after a space; single quotes
 * keep the value verbatim, double quotes take escapes, and either may
 * span lines.
 */

type Lookup = (name: string) => string | undefined;

/** `=` is absent for a bare `KEY`, which takes its value from outside. */
const ASSIGNMENT = /(?:export[ \t]+)?([\w.[\]-]+)[ \t]*([=:]?)[ \t]*/uy;
const SINGLE_QUOTED = /'((?:[^'\\]|\\[\s\S])*)'/uy;
const DOUBLE_QUOTED = /"((?:[^"\\]|\\[\s\S])*)"/uy;
const REST_OF_LINE = /[^\r\n]*/uy;

const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  r: "\r",
  t: "\t",
  $: "$$",
};

const unescape = (value: string): string =>
  value.replaceAll(/\\([\s\S])/gu, (raw, char: string) => {
    if (/["\\]/u.test(char)) return char;
    return ESCAPES[char] ?? raw;
  });

/** The match of a sticky `pattern` at `offset`. */
const matchAt = (
  pattern: RegExp,
  text: string,
  offset: number,
): RegExpExecArray | null => {
  pattern.lastIndex = offset;
  return pattern.exec(text);
};

/** The value written at `offset`, and where it ends. */
const readValue = (
  text: string,
  offset: number,
  expand: (value: string) => string,
): { value: string; end: number } => {
  const single = matchAt(SINGLE_QUOTED, text, offset);
  if (single) {
    const value = single[1].replaceAll(String.raw`\'`, "'");
    return { value, end: SINGLE_QUOTED.lastIndex };
  }
  const double = matchAt(DOUBLE_QUOTED, text, offset);
  if (double) {
    return { value: expand(unescape(double[1])), end: DOUBLE_QUOTED.lastIndex };
  }
  const line = matchAt(REST_OF_LINE, text, offset)![0];
  const comment = line.indexOf(" #");
  const value = comment === -1 ? line : line.slice(0, comment);
  return { value: expand(value.trim()), end: offset + line.length };
};

/**
 * Read the assignments of `text` into `values`. As in Compose, a
 * reference takes its value from `lookup` first, then from `values`,
 * which may already hold earlier files. Returns the 1-based lines that
 * are neither an assignment nor a comment.
 */
export const parseDotenv = (
  text: string,
  values: Map<string, string>,
  lookup?: Lookup,
): readonly number[] => {
  const malformedLines: number[] = [];
  // A variable nobody sets is empty.
  const expand = (value: string): string =>
    interpolate(
      substitute(value, (name) => lookup?.(name) ?? values.get(name)),
    ).replaceAll(/\$\$|\$\{\w+\}/gu, (raw) => (raw === "$$" ? raw : ""));
  let offset = 0;
  let line = 1;
  while (offset < text.length) {
    const start = offset;
    offset += matchAt(/[ \t\uFEFF]*/uy, text, offset)![0].length;
    const [whole, name, separator] = matchAt(ASSIGNMENT, text, offset) ?? [""];
    offset += whole.length;
    if (separator) {
      const { value, end } = readValue(text, offset, expand);
      values.set(name, value);
      offset = end;
    } else if (/[^\s#]/u.test(text[offset] ?? "\n")) {
      malformedLines.push(line);
    } else if (name) {
      const inherited = lookup?.(name);
      if (inherited !== undefined) values.set(name, inherited);
    }
    const newline = text.indexOf("\n", offset);
    offset = newline === -1 ? text.length : newline + 1;
    line += text.slice(start, offset).split("\n").length - 1;
  }
  return malformedLines;
};

/** `format: raw` — the value is the rest of the line, as is. */
export const parseRawDotenv = (
  text: string,
  values: Map<string, string>,
): readonly number[] => {
  const malformedLines: number[] = [];
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    if (/^\s*(?:#|$)/u.test(line)) continue;
    const equals = line.indexOf("=");
    if (equals === -1) malformedLines.push(index + 1);
    else values.set(line.slice(0, equals).trim(), line.slice(equals + 1));
  }
  return malformedLines;
};
