/** `$$`, `$NAME`, `${NAME}`, or `${NAME` with its operator. */
const TOKEN_RE = /\$(?:\$|([a-z_]\w*)|\{([a-z_]\w*)(\}|:?[-?+]))/giu;

/** `$$` (without a name) or a reference. */
interface Token {
  readonly raw: string;
  readonly name?: string;
  readonly operator?: string;
  /** What follows the operator. */
  readonly word: string;
}

/**
 * Where `${NAME:-word}` at `start` ends, as compose-go counts it: the
 * character after a `{` is skipped, so `${A:-{}` and `${A:-{}}` are whole.
 * A reference that never balances ends at the `last` brace.
 */
const closingBrace = (line: string, start: number, last: number): number => {
  let open = 0;
  for (let i = start; i <= last; i++) {
    if (line[i] === "{") {
      open++;
      i++;
    } else if (line[i] === "}") {
      open--;
      if (open === 0) return i;
    }
  }
  return last;
};

/** Replace the tokens of one line. Where `replace` gives `undefined`, the
 *  `$` is text, like one that starts no token. */
const replaceInLine = (
  line: string,
  replace: (token: Token) => string | undefined,
  changeText: (text: string) => string,
): string => {
  const last = line.lastIndexOf("}");
  let out = "";
  let textStart = 0;
  let from = 0;
  for (;;) {
    // Set every time: `replace` may come back here for the word.
    TOKEN_RE.lastIndex = from;
    const match = TOKEN_RE.exec(line);
    if (!match) return out + changeText(line.slice(textStart));
    const start = match.index;
    from = start + 1;
    const wordStart = start + match[0].length;
    const operator = match[3] === "}" ? undefined : match[3];
    if (operator && last < wordStart) continue;
    const end = operator ? closingBrace(line, start, last) + 1 : wordStart;
    const text = replace({
      raw: line.slice(start, end),
      name: match[1] ?? match[2],
      operator,
      word: line.slice(wordStart, end - 1),
    });
    if (text === undefined) continue;
    out += changeText(line.slice(textStart, start)) + text;
    textStart = end;
    from = end;
  }
};

/** In Compose no reference spans lines. */
const replaceTokens = (
  input: string,
  replace: (token: Token) => string | undefined,
  changeText: (text: string) => string = (text) => text,
): string =>
  input.includes("$")
    ? input
        .split("\n")
        .map((line) => replaceInLine(line, replace, changeText))
        .join("\n")
    : changeText(input);

/**
 * Compose variable interpolation, with the variables `lookup` knows. Any
 * other one is unset: `${V:-x}` → `x`, `${V:+x}` → empty. Without a
 * default it stays as written (`${V:?msg}` as `${V}`), or becomes what
 * `unset` makes of it. The result is final: `$$` is a `$` in it, so a
 * second pass would read references that are not there.
 */
export const interpolate = (
  input: string,
  lookup?: (name: string) => string | undefined,
  unset: (reference: string) => string = (reference) => reference,
): string =>
  replaceTokens(input, ({ raw, name, operator, word }) => {
    if (name === undefined) return "$";
    const value = lookup?.(name);
    const isSet =
      value !== undefined && !(operator?.startsWith(":") && value === "");
    if (operator?.endsWith("+")) {
      return isSet ? interpolate(word, lookup, unset) : "";
    }
    if (isSet) return value;
    if (operator?.endsWith("-")) return interpolate(word, lookup, unset);
    return value ?? unset(operator ? `\${${name}}` : raw);
  });

/** Compose refuses a value with a `${` that starts no reference. */
const isWellFormed = (word: string): boolean => {
  let areWordsFine = true;
  const rest = replaceTokens(word, (token) => {
    areWordsFine &&= isWellFormed(token.word);
    return " ";
  });
  return areWordsFine && !rest.includes("${");
};

/** Apply `change` to the text around the references that `isReference`
 *  takes for one: `$NAME`, `${NAME}`, `${NAME:-x}`. */
export const outsideReferences = (
  input: string,
  change: (text: string) => string,
  isReference: (raw: string) => boolean = () => true,
): string =>
  replaceTokens(
    input,
    ({ raw, name, word }) =>
      name !== undefined && isWellFormed(word) && isReference(raw)
        ? raw
        : undefined,
    change,
  );
