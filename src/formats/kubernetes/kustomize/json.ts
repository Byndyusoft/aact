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
export const cloneJson = <T>(value: T, around: readonly unknown[] = []): T => {
  if (value === null || typeof value !== "object" || value instanceof Date)
    return value;
  if (around.includes(value))
    throw new Error("a YAML alias refers to the block it is in");
  const inside = [...around, value];
  if (Array.isArray(value))
    return value.map((v: unknown) => cloneJson(v, inside)) as T;
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, cloneJson(v, inside)]),
  ) as T;
};

/** What `map` itself holds under `key`: a path from a file may say
 *  `__proto__`, and that object belongs to the whole process. */
export const ownValue = (map: JsonMap, key: string): unknown =>
  Object.hasOwn(map, key) ? map[key] : undefined;

/** The map at `keys` below `root`; missing ones are created on demand. */
export const mapAt = (
  root: JsonMap,
  keys: readonly string[],
  create: boolean,
): JsonMap | undefined => {
  let node = root;
  for (const key of keys) {
    const next = ownValue(node, key);
    if (isMap(next)) {
      node = next;
      continue;
    }
    if (!create || next != null) return undefined;
    const created: JsonMap = {};
    node[key] = created;
    node = created;
  }
  return node;
};
