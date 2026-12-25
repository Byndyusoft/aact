/** `$$`, or a `$` that starts no reference: a plain `$`. */
const LITERAL_RE = /\$\$|\$(?![a-z_{])/giu;

/** Innermost `$NAME`, `${NAME}` or `${NAME<op>word}`. */
const REFERENCE_RE = /\$([a-z_]\w*)|\$\{([a-z_]\w*)(?:(:?[-?+])([^$}]*))?\}/giu;

/** `$`, `{` and `}` of finished text, kept out of the next pass. */
const HIDDEN = new Map([
  ["$", "\u0001"],
  ["{", "\u0002"],
  ["}", "\u0003"],
]);
const VISIBLE = new Map([...HIDDEN].map(([char, hidden]) => [hidden, char]));

const hide = (text: string): string =>
  text.replaceAll(/[${}]/gu, (char) => HIDDEN.get(char)!);

/** One reference: `replace` gives its text, without `$`, `{` and `}` left
 *  in the open. */
type Replace = (
  name: string,
  operator: string | undefined,
  word: string,
  raw: string,
) => string;

/** Replace references from the inside out. */
const replaceReferences = (input: string, replace: Replace): string => {
  if (!input.includes("$")) return input;
  let current = input.replaceAll(LITERAL_RE, HIDDEN.get("$")!);
  for (;;) {
    const next = current.replaceAll(
      REFERENCE_RE,
      (
        raw: string,
        bare: string | undefined,
        braced: string | undefined,
        operator: string | undefined,
        word: string | undefined,
      ) => replace((bare ?? braced)!, operator, word ?? "", raw),
    );
    if (next === current) break;
    current = next;
  }
  return current.replaceAll(
    // eslint-disable-next-line no-control-regex -- the markers set above
    /[\u0001-\u0003]/gu,
    (hidden) => VISIBLE.get(hidden)!,
  );
};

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
  replaceReferences(input, (name, operator, word, raw) => {
    const value = lookup?.(name);
    const isSet =
      value !== undefined && !(operator?.startsWith(":") && value === "");
    if (operator?.endsWith("+")) return isSet ? word : "";
    if (isSet) return hide(value);
    if (operator?.endsWith("-")) return word;
    return hide(value ?? unset(operator ? `\${${name}}` : raw));
  });

const WHOLE_REFERENCE_RE =
  /(\$(?:[a-z_]\w*|\{[a-z_]\w*(?::?[-?+][^{}$]*)?\}))/iu;

/** Apply `change` to the text around `$NAME`, `${NAME}`, `${NAME:-x}`. */
export const outsideReferences = (
  input: string,
  change: (text: string) => string,
): string =>
  input
    .split(WHOLE_REFERENCE_RE)
    .map((part, i) => (i % 2 === 0 ? change(part) : part))
    .join("");
