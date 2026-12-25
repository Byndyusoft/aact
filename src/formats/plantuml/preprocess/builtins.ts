import type { Value } from "./values";
import { isJson, isTrue, NotComputable, stringify } from "./values";

/** Where an integer is expected, a text counts as 0; see `%intval`. */
const int = (value: Value): number => (typeof value === "number" ? value : 0);

const parseInteger = (text: string): number => {
  if (!/^[+-]?\d+$/u.test(text)) throw new NotComputable("not an integer");
  return Number(text);
};

const mod = (a: number, b: number): number => {
  if (b === 0) throw new NotComputable("division by zero");
  return a % b;
};

const toBoolean = (value: Value): number => {
  const text = stringify(value).toLowerCase();
  if (text === "true") return 1;
  return text === "false" || text === "0" ? 0 : Number(isTrue(value));
};

const size = (value: Value): number => {
  if (Array.isArray(value)) return value.length;
  if (isJson(value)) return Object.keys(value).length;
  return typeof value === "string" ? value.length : 0;
};

const parseJson = (text: string): Value => {
  try {
    return JSON.parse(text) as Value;
  } catch {
    throw new NotComputable("invalid JSON");
  }
};

/** Split on every character of `delimiters`, empty parts left out. */
const splitOnAny = (text: string, delimiters: string): string[] => {
  const parts = [""];
  for (const ch of text) {
    if (delimiters.includes(ch)) parts.push("");
    else parts[parts.length - 1] += ch;
  }
  return parts.filter((part) => part !== "");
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
  "%intval": (s) => parseInteger(stringify(s)),
  "%lower": (s) => stringify(s).toLowerCase(),
  "%mod": (a, b) => mod(int(a), int(b)),
  "%n": () => NEWLINE,
  "%newline": () => NEWLINE,
  "%not": (v) => (isTrue(v) ? 0 : 1),
  "%ord": (s) => stringify(s).codePointAt(0) ?? 0,
  "%percent": () => "%",
  "%size": (v) => size(v),
  "%splitstr": (s, delimiters) =>
    splitOnAny(stringify(s), stringify(delimiters)),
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

/** Every builtin of PlantUML 1.2026.6, for `%function_exists`. */
export const BUILTINS: ReadonlySet<string> = new Set(
  (
    "and backslash boolval breakline call_user_func chr darken date dec2hex dirpath dollar " +
    "eval false feature file_exists filedate filename filename_no_extension function_exists " +
    "get_all_stdlib get_all_theme get_current_theme get_json_keys get_json_type get_stdlib " +
    "get_variable_value getenv hex2dec hsl_color intval invoke_procedure is_dark is_light " +
    "json_add json_key_exists json_merge json_remove json_set left_align lighten load_json " +
    "lower mod n nand newline nor not now nxor or ord percent random retrieve_procedure " +
    "reverse_color reverse_hsluv_color right_align set_variable_value size splitstr " +
    "splitstr_regex str2json string strlen strpos substr tab true upper variable_exists " +
    "version xargs xor"
  )
    .split(" ")
    .map((name) => `%${name}`),
);
