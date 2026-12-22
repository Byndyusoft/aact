/** Plain data from YAML / JSON, edited in place while a kustomization
 *  is being built. */
export type JsonMap = Record<string, unknown>;

export const isMap = (value: unknown): value is JsonMap =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export const asMap = (value: unknown): JsonMap => (isMap(value) ? value : {});

export const asList = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value : [];

export const asString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** Scalars as Kubernetes stores label and annotation values. */
export const stringMap = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(asMap(value))
      .filter(([, v]) => ["string", "number", "boolean"].includes(typeof v))
      .map(([k, v]) => [k, String(v)]),
  );

/** A copy that shares nothing, unlike `structuredClone`: YAML aliases are
 *  one object, and an edit of one place would show in the other. */
export const cloneJson = <T>(value: T): T => {
  if (Array.isArray(value)) return value.map((v: unknown) => cloneJson(v)) as T;
  if (!isMap(value) || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, cloneJson(v)]),
  ) as T;
};

/** The map at `keys` below `root`; missing ones are created on demand. */
export const mapAt = (
  root: JsonMap,
  keys: readonly string[],
  create: boolean,
): JsonMap | undefined => {
  let node = root;
  for (const key of keys) {
    if (!isMap(node[key])) {
      if (!create || node[key] != null) return undefined;
      node[key] = {};
    }
    node = node[key] as JsonMap;
  }
  return node;
};
