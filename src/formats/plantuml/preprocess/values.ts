/** Values of the PlantUML preprocessor: strings, integers and JSON. */
export type Value =
  | string
  | number
  | boolean
  | null
  | readonly Value[]
  | { readonly [key: string]: Value };

/**
 * An expression that depends on something outside the source (`%date()`,
 * `%getenv("X")`, an undefined variable) or that aact does not know.
 */
export class NotComputable extends Error {}

/** The text is not an expression at all. */
export class ExpressionSyntaxError extends NotComputable {}

export const isJson = (
  value: Value | undefined,
): value is readonly Value[] | { readonly [key: string]: Value } =>
  typeof value === "object" && value !== null;

/** What the value prints as in diagram text. */
export const stringify = (value: Value): string => {
  if (typeof value === "string") return value;
  return typeof value === "number" ? String(value) : JSON.stringify(value);
};

/** Any non-empty string is true, `"0"` included — as in PlantUML. */
export const isTrue = (value: Value): boolean => {
  if (typeof value === "string") return value !== "";
  if (typeof value === "number") return value !== 0;
  return Boolean(value);
};

export const member = (value: Value, key: Value): Value => {
  const found = Array.isArray(value)
    ? (value as readonly (Value | undefined)[])[Number(key)]
    : (value as Record<string, Value | undefined>)[stringify(key)];
  if (found === undefined) {
    // PlantUML: an absent key is empty, an index past the end an error.
    if (!Array.isArray(value)) return "";
    throw new NotComputable(`no "${stringify(key)}" in the JSON value`);
  }
  return item(found);
};

/** A value taken out of JSON: PlantUML does not calculate with its numbers,
 *  they are text from there on, and so are `true`, `false` and `null`. */
export const item = (value: Value): Value =>
  isJson(value) ? value : String(value);
