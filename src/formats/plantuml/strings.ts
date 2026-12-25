/**
 * C4-PlantUML string helpers.
 *
 * There are two independent escaping layers:
 *  - PlantUML string literal syntax (quotes, `\`, line breaks).
 *  - PlantUML Creole markup inside rendered text. In particular, `//`
 *    starts italic markup, so raw URLs such as `https://...` render as
 *    broken `[https: ...]</size>//` labels unless the slash pair is
 *    escaped with `~`.
 */

const escapeCreoleText = (value: string): string =>
  value.replaceAll("//", "~//");

/** `\\` is a backslash, but PlantUML still sees `\n` and `\t` in `\\n` and
 *  `\\t`: a zero-width space keeps the two characters apart. The code of a
 *  quote, when it is the text itself, is written with the code of its `<`. */
const BACKSLASH = String.raw`\\`;
const SPLIT_BACKSLASH = `${BACKSLASH}<U+200B>`;

const escapeControls = (value: string): string =>
  value
    .replaceAll("<U+0022>", "<U+003C>U+0022>")
    .replaceAll(/\\(n|t|<U\+200B>)?/g, (_match, next?: string) =>
      next ? SPLIT_BACKSLASH + next : BACKSLASH,
    )
    .replaceAll(/\r\n?|\n/g, String.raw`\n`)
    .replaceAll("\t", String.raw`\t`);

/** The value as it stands between double quotes. PlantUML has no `\"`: a
 *  quote ends the string. */
export const escapeQuoted = (value: string): string =>
  escapeControls(value).replaceAll('"', "<U+0022>");

/** Quote a string argument used as metadata, e.g. `$link` target. */
export const quotePlantumlArg = (value: string): string =>
  value.includes('"') && !value.includes("'")
    ? `'${escapeControls(value)}'`
    : `"${escapeQuoted(value)}"`;

/** Quote a string argument that C4-PlantUML renders as visible text. */
export const quotePlantumlText = (value: string): string =>
  quotePlantumlArg(escapeCreoleText(value));

const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  // Line breaks that also align the line before them.
  l: "\n",
  r: "\n",
  "\\": "\\",
  // Not PlantUML: earlier versions of aact wrote it.
  '"': '"',
};

/** The text a string argument stands for, given what is between its quotes. */
export const decodePlantumlText = (inner: string): string => {
  // Most texts have nothing to decode.
  if (!/\\|~\/|<U/.test(inner)) return inner;
  return inner
    .replaceAll(
      /\\(?:\\<U\+200B>|.)/g,
      (sequence) => ESCAPES[sequence[1]] ?? sequence,
    )
    .replaceAll("~//", "//")
    .replaceAll("<U+0022>", '"')
    .replaceAll("<U+003C>U+0022>", "<U+0022>");
};
