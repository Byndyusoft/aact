import type { Value } from "./values";
import { isJson, isTrue, NotComputable, stringify } from "./values";

const int = (value: Value): number => {
  const n =
    typeof value === "number" ? value : Number.parseInt(stringify(value), 10);
  if (!Number.isFinite(n)) throw new NotComputable("not an integer");
  return n;
};

const toBoolean = (value: Value): number => {
  const text = stringify(value).toLowerCase();
  if (text === "true") return 1;
  return text === "false" ? 0 : Number(isTrue(value));
};

const size = (value: Value): number => {
  if (Array.isArray(value)) return value.length;
  return isJson(value) ? Object.keys(value).length : stringify(value).length;
};

const parseJson = (text: string): Value => {
  try {
    return JSON.parse(text) as Value;
  } catch {
    throw new NotComputable("invalid JSON");
  }
};

/** Stays text: the label reader downstream turns it into a line break. */
const NEWLINE = "%newline()";

/**
 * Builtins whose result follows from the arguments alone. The rest —
 * clock, environment, files, colours, theme and version queries — are
 * left out on purpose: the model must not depend on where it is read.
 */
export const PURE_BUILTINS: Readonly<
  Record<string, (...args: readonly Value[]) => Value>
> = {
  "%backslash": () => "\\",
  "%boolval": (v) => toBoolean(v),
  "%breakline": () => NEWLINE,
  "%chr": (code) => {
    const point = int(code);
    if (point < 0 || point > 1_114_111) {
      throw new NotComputable("not a character");
    }
    return String.fromCodePoint(point);
  },
  "%dec2hex": (n) => int(n).toString(16),
  "%dollar": () => "$",
  "%false": () => 0,
  "%hex2dec": (s) => Number.parseInt(stringify(s), 16) || 0,
  "%intval": (s) => int(s),
  "%lower": (s) => stringify(s).toLowerCase(),
  "%mod": (a, b) => int(a) % int(b),
  "%n": () => NEWLINE,
  "%newline": () => NEWLINE,
  "%not": (v) => (isTrue(v) ? 0 : 1),
  "%ord": (s) => stringify(s).codePointAt(0) ?? 0,
  "%percent": () => "%",
  "%size": (v) => size(v),
  "%splitstr": (s, delimiter) =>
    stringify(s)
      .split(stringify(delimiter))
      .filter((part) => part !== ""),
  "%str2json": (s) => parseJson(stringify(s)),
  "%string": (v) => stringify(v),
  "%strlen": (s) => stringify(s).length,
  "%strpos": (s, part) => stringify(s).indexOf(stringify(part)),
  "%substr": (s, start, ...length) => {
    const text = stringify(s).slice(int(start));
    return length.length === 0 ? text : text.slice(0, int(length[0]));
  },
  "%true": () => 1,
  "%upper": (s) => stringify(s).toUpperCase(),
};

/** Left as written in diagram text; see {@link NEWLINE}. */
export const TEXT_BUILTINS = new Set(["%breakline", "%n", "%newline"]);
