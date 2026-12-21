/** Innermost `$NAME`, `${NAME}` or `${NAME<op>word}`; `$$` is a `$`. */
const REFERENCE_RE = /\$\$|\$(\w+)|\$\{(\w+)(?:(:?[-?+])([^${}]*))?\}/gu;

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
  let current = input;
  for (;;) {
    const next = current.replaceAll(
      REFERENCE_RE,
      (
        raw: string,
        bare: string | undefined,
        braced: string | undefined,
        operator: string | undefined,
        word: string | undefined,
      ) => {
        const name = bare ?? braced;
        return name === undefined
          ? hide(raw)
          : replace(name, operator, word ?? "", raw);
      },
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
 * Compose variable interpolation with nothing set in the environment:
 * `${V:-x}` → `x`, `${V:?msg}` → `${V}`, `${V:+x}` → empty. A variable
 * without a default stays as `${V}` — its value is not in the file.
 */
export const interpolate = (input: string): string =>
  replaceReferences(input, (name, operator, word, raw) => {
    if (operator === undefined) return hide(raw);
    if (operator.endsWith("-")) return word;
    return operator.endsWith("+") ? "" : hide(`\${${name}}`);
  });

/**
 * Put in the variables `lookup` knows. A reference to any other one
 * stays, default included — see `interpolate` for those.
 */
export const substitute = (
  input: string,
  lookup: (name: string) => string | undefined,
): string =>
  replaceReferences(input, (name, operator, word, raw) => {
    const value = lookup(name);
    // `$NAME` gets its braces, or it would run into what follows it.
    if (value === undefined) return hide(operator ? raw : `\${${name}}`);
    const isSet = !operator?.startsWith(":") || value !== "";
    if (operator?.endsWith("+")) return isSet ? word : "";
    return isSet || operator?.endsWith("?") ? hide(value) : word;
  });
