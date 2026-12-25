import * as v from "valibot";

import type {
  Boundary,
  BoundaryKind,
  Element,
  ElementKind,
  WorkspaceMetadata,
} from "../../model";

/**
 * Runtime mirror of `schemas/aact-model-v1.json` for the model-json
 * loader. A hand-authored or edited `*.aact.json` is checked against it
 * before it reaches `buildModel`, so a wrong type fails with the JSON
 * path at fault (exit 2) instead of a TypeError deep in a rule, and
 * whatever loads re-serialises to a document the schema accepts.
 *
 * Fields with an obvious default may be omitted — `external` (false),
 * `description` (""), `tags` / `relations` / `elementNames` /
 * `boundaryNames` ([]), and `name` / `label` (the record key). Present
 * fields must have the right type.
 */

const ELEMENT_KINDS = [
  "Person",
  "System",
  "Container",
  "ContainerDb",
  "ContainerQueue",
  "Component",
  "ComponentDb",
  "ComponentQueue",
] as const satisfies readonly ElementKind[];

const BOUNDARY_KINDS = [
  "System",
  "Container",
  "Component",
  "Enterprise",
] as const satisfies readonly BoundaryKind[];

/** 1-based line / column, 0-based offset — see `SourcePosition`. */
const SourcePositionSchema = v.object({
  line: v.pipe(v.number(), v.integer(), v.minValue(1)),
  col: v.pipe(v.number(), v.integer(), v.minValue(1)),
  offset: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

/** All-or-nothing: a partial location is rejected, never patched. */
const SourceLocationSchema = v.object({
  file: v.string(),
  start: SourcePositionSchema,
  end: SourcePositionSchema,
  generated: v.optional(v.literal(true)),
});

const PropertiesSchema = v.record(v.string(), v.string());
const StringList = v.optional(v.array(v.string()), () => []);

const RelationSchema = v.object({
  to: v.string(),
  description: v.optional(v.string()),
  technology: v.optional(v.string()),
  tags: StringList,
  sprite: v.optional(v.string()),
  order: v.optional(v.number()),
  link: v.optional(v.string()),
  properties: v.optional(PropertiesSchema),
  sourceLocation: v.optional(SourceLocationSchema),
});

const ElementSchema = v.object({
  name: v.optional(v.string()),
  label: v.optional(v.string()),
  kind: v.picklist(ELEMENT_KINDS),
  external: v.optional(v.boolean(), false),
  description: v.optional(v.string(), ""),
  technology: v.optional(v.string()),
  tags: StringList,
  sprite: v.optional(v.string()),
  relations: v.optional(v.array(RelationSchema), () => []),
  link: v.optional(v.string()),
  properties: v.optional(PropertiesSchema),
  sourceLocation: v.optional(SourceLocationSchema),
});

const BoundarySchema = v.object({
  name: v.optional(v.string()),
  label: v.optional(v.string()),
  kind: v.picklist(BOUNDARY_KINDS),
  role: v.optional(v.picklist(["database", "queue"])),
  technology: v.optional(v.string()),
  description: v.optional(v.string()),
  tags: StringList,
  elementNames: StringList,
  boundaryNames: StringList,
  relations: v.optional(v.array(RelationSchema)),
  link: v.optional(v.string()),
  properties: v.optional(PropertiesSchema),
  sourceLocation: v.optional(SourceLocationSchema),
});

const WorkspaceSchema = v.object({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  extendsTarget: v.optional(v.string()),
});

export interface ValidatedModelInput {
  readonly elements: readonly Element[];
  readonly boundaries: readonly Boundary[];
  readonly rootBoundaryNames: readonly string[];
  readonly workspace?: WorkspaceMetadata;
}

/** Thrown for input that does not match the model-json shape. The CLI
 * maps it to `model.parseError` (exit 2). */
export class ModelJsonShapeError extends SyntaxError {
  override readonly name = "ModelJsonShapeError";
}

const describe = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : typeof value;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `a.b` for identifier-like keys, `a["x y"]` otherwise. */
const joinPath = (base: string, key: string | number): string => {
  if (typeof key === "number") return `${base}[${key}]`;
  const segment = /^[A-Za-z_$][\w$]*$/u.test(key)
    ? `.${key}`
    : `[${JSON.stringify(key)}]`;
  return base === "" ? segment.replace(/^\./u, "") : `${base}${segment}`;
};

const fail = (source: string, path: string, problem: string): never => {
  throw new ModelJsonShapeError(
    `${source}: invalid model-json at "${path || "(root)"}": ${problem}`,
  );
};

const parseAt = <T extends v.GenericSchema>(
  schema: T,
  value: unknown,
  source: string,
  path: string,
): v.InferOutput<T> => {
  const result = v.safeParse(schema, value);
  if (result.success) return result.output;
  const [issue] = result.issues;
  let at = path;
  for (const item of issue.path ?? []) {
    at = joinPath(at, item.key as string | number);
  }
  return fail(source, at, issue.message);
};

/** A `Record<name, T>` map. Entries are read with `Object.entries`, so
 * keys like `__proto__` or `constructor` are ordinary names. */
const entriesAt = (
  value: unknown,
  source: string,
  path: string,
): [string, unknown][] => {
  if (!isRecord(value)) {
    return fail(
      source,
      path,
      `expected an object keyed by name, got ${describe(value)}`,
    );
  }
  return Object.entries(value);
};

const nameFor = (
  declared: string | undefined,
  key: string,
  source: string,
  path: string,
): string => {
  if (declared !== undefined && declared !== key) {
    fail(
      source,
      joinPath(path, "name"),
      `"${declared}" does not match its key "${key}"; relations and boundaries refer to elements by key, so the two must be equal`,
    );
  }
  return key;
};

/**
 * Validate the `{ elements, boundaries, rootBoundaryNames, workspace? }`
 * payload found at `path` (`model`, `data.model` or the root) and
 * normalise omitted optional fields. Throws `ModelJsonShapeError`.
 */
export const validateModelInput = (
  raw: Record<string, unknown>,
  source: string,
  path: string,
): ValidatedModelInput => {
  const elementsPath = joinPath(path, "elements");
  const elements = entriesAt(raw.elements, source, elementsPath).map(
    ([key, value]): Element => {
      const at = joinPath(elementsPath, key);
      const parsed = parseAt(ElementSchema, value, source, at);
      const name = nameFor(parsed.name, key, source, at);
      return { ...parsed, name, label: parsed.label ?? name };
    },
  );

  const boundariesPath = joinPath(path, "boundaries");
  const boundaries = entriesAt(raw.boundaries, source, boundariesPath).map(
    ([key, value]): Boundary => {
      const at = joinPath(boundariesPath, key);
      const parsed = parseAt(BoundarySchema, value, source, at);
      const name = nameFor(parsed.name, key, source, at);
      return { ...parsed, name, label: parsed.label ?? name };
    },
  );

  const rootBoundaryNames = parseAt(
    v.array(v.string()),
    raw.rootBoundaryNames,
    source,
    joinPath(path, "rootBoundaryNames"),
  );

  const workspace =
    raw.workspace === undefined
      ? undefined
      : parseAt(
          WorkspaceSchema,
          raw.workspace,
          source,
          joinPath(path, "workspace"),
        );

  return {
    elements,
    boundaries,
    rootBoundaryNames,
    ...(workspace ? { workspace } : {}),
  };
};
