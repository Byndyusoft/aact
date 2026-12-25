/** Identifier of a variable, function, macro or builtin, sigil included. */
const NAME_RE = /[$%]?[\p{L}_][\p{L}\p{N}_]*/uy;

/** The identifier starting exactly at `index`. */
export const nameAt = (text: string, index: number): string | undefined => {
  NAME_RE.lastIndex = index;
  return NAME_RE.exec(text)?.[0];
};

export const skipSpace = (text: string, index: number): number => {
  let i = index;
  while (i < text.length && /\s/u.test(text[i])) i++;
  return i;
};

/** Whether nothing of the argument is left at `index`. */
const endsArgument = (text: string, index: number): boolean => {
  let i = index;
  while (text[i] === " " || text[i] === "\t") i++;
  return i >= text.length || ",)\r\n".includes(text[i]);
};

/**
 * Index just past the `"…"` opened at `index`, or `-1`. To PlantUML the
 * first `"` closes it, `"C:\temp\"` included. Files written by older
 * versions of aact have `\"` for a quote inside, so a string that is a whole
 * argument when read that way is.
 */
export const doubleQuotedEnd = (text: string, index: number): number => {
  let escaped = -1;
  let i = index + 1;
  while (i < text.length && text[i] !== '"') {
    if (text[i] === "\\") {
      i++;
      if (text[i] === '"' && escaped === -1) escaped = i + 1;
    }
    i++;
  }
  const end = i < text.length ? i + 1 : -1;
  if (escaped === -1) return end;
  const isWhole =
    end !== -1 &&
    endsArgument(text, end) &&
    !text.slice(escaped, end).includes("\n");
  return isWhole || !endsArgument(text, escaped) ? end : escaped;
};

/** Index just past the string opened by the quote at `index`; `-1` when
 *  it is not closed on the same line. */
export const stringEnd = (text: string, index: number): number => {
  const quote = text[index];
  if (quote === '"') {
    const end = doubleQuotedEnd(text, index);
    return end !== -1 && text.slice(index, end).includes("\n") ? -1 : end;
  }
  for (let i = index + 1; i < text.length && text[i] !== "\n"; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return -1;
};

/** Index just past the `"…"` opened at `index` in a JSON literal, or `-1`:
 *  only there `\"` is a quote inside the text. */
export const jsonStringEnd = (text: string, index: number): number => {
  for (let i = index + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i + 1;
  }
  return -1;
};

/** Whether the `'` at `index` stands inside a word: `it's`. */
export const isApostrophe = (text: string, index: number): boolean =>
  /[\p{L}\p{N}_]/u.test(text[index - 1] ?? "") &&
  /\p{L}/u.test(text[index + 1] ?? "");

/** A `'` opens a string only where an operand starts, so that an
 *  apostrophe inside a bare word stays text. */
const opensString = (text: string, index: number): boolean => {
  if (text[index] === '"') return true;
  if (text[index] !== "'") return false;
  let i = index - 1;
  while (i >= 0 && /\s/u.test(text[i])) i--;
  return i < 0 || "(,=+[{:&|<>!".includes(text[i]);
};

const PAIRS: Readonly<Partial<Record<string, string>>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

/**
 * Index of the bracket closing the one at `open`, strings skipped, or
 * `-1`. Only brackets of that same kind nest.
 */
export const closingIndex = (text: string, open: number): number => {
  const close = PAIRS[text[open]];
  const inJson = text[open] !== "(";
  let depth = 0;
  let i = open;
  while (i < text.length) {
    if (opensString(text, i)) {
      const end =
        inJson && text[i] === '"' ? jsonStringEnd(text, i) : stringEnd(text, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (text[i] === text[open]) depth++;
    else if (text[i] === close && --depth === 0) return i;
    i++;
  }
  return -1;
};

export interface RawArg {
  /** Text between the commas, trimmed. */
  readonly text: string;
  /** Offset of `text` in the scanned string. */
  readonly start: number;
}

/**
 * Arguments between the parentheses `open` and `close`, split on
 * top-level commas. An empty list for `()`.
 */
export const splitArgs = (
  text: string,
  open: number,
  close: number,
): RawArg[] => {
  if (text.slice(open + 1, close).trim() === "") return [];
  const args: RawArg[] = [];
  let from = open + 1;
  const push = (to: number): void => {
    const raw = text.slice(from, to);
    const lead = raw.length - raw.trimStart().length;
    args.push({ text: raw.trim(), start: from + lead });
    from = to + 1;
  };
  let i = from;
  while (i < close) {
    const end = opensString(text, i) ? stringEnd(text, i) : -1;
    if (end !== -1) {
      i = end;
      continue;
    }
    if (PAIRS[text[i]] !== undefined) {
      const nested = closingIndex(text, i);
      if (nested !== -1 && nested < close) {
        i = nested + 1;
        continue;
      }
    }
    if (text[i] === ",") push(i);
    i++;
  }
  push(close);
  return args;
};

const KEYWORD_RE = /^(\$?[\p{L}_][\p{L}\p{N}_]*)\s*=(?!=)\s*/u;

/** `$name=value` → the name and where the value starts. */
export const keywordArg = (
  arg: string,
): { readonly name: string; readonly length: number } | undefined => {
  const match = KEYWORD_RE.exec(arg);
  return match ? { name: match[1], length: match[0].length } : undefined;
};

/** Contents of a text that is exactly one quoted string. */
export const unquote = (text: string): string | undefined => {
  if (text.length < 2 || (text[0] !== '"' && text[0] !== "'")) return undefined;
  return stringEnd(text, 0) === text.length ? text.slice(1, -1) : undefined;
};
