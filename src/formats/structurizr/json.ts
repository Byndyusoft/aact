import type {
  Boundary,
  Element,
  ElementKind,
  ModelBuildResult,
  ModelIssue,
  Relation,
  WorkspaceMetadata,
} from "../../model";
import { buildModel } from "../../model";
import {
  inferComponentKind,
  inferKindFromTechnology,
} from "../_shared/kindHeuristics";
import { parseCsvTags } from "../_shared/tags";
import { boundaryRelationMessage } from "./boundaryRelation";
import type {
  StructurizrComponent,
  StructurizrContainer,
  StructurizrCustomElement,
  StructurizrDeploymentNode,
  StructurizrPerson,
  StructurizrPerspective,
  StructurizrPerspectives,
  StructurizrProperties,
  StructurizrRelationship,
  StructurizrSoftwareSystem,
  StructurizrWorkspace,
} from "./types";
import {
  hasExternalTag,
  STRUCTURIZR_INTERACTION_ASYNC,
  STRUCTURIZR_LOCATION_EXTERNAL,
  STRUCTURIZR_TAG_ASYNC,
} from "./types";

/**
 * Structurizr `workspace.json` (structurizr-cli / Structurizr export) →
 * Model. The mapping mirrors the DSL loader (`parser/toModel.ts`) so
 * the same architecture loads to the same Model from either source:
 *
 *  - a software system with containers, and a container with
 *    components, become boundaries; everything else is an element;
 *  - `External` (tag or `location`) marks any element external, and
 *    the descendants of an external system / container inherit it;
 *  - `customElements` load as Containers, like the DSL `element`;
 *  - relationships that cannot be represented (boundary endpoints,
 *    deployment elements) are dropped with a `loader-warning` that
 *    uses the DSL loader's codes.
 *
 * Duplicate names reach `buildModel`, which reports them as
 * `duplicate-element-name` instead of silently keeping one.
 */

const SOURCE = "structurizr";
const STRUCTURIZR_DSL_IDENTIFIER = "structurizr.dsl.identifier";

interface Identified {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly properties?: StructurizrProperties;
}

/** Structurizr ids are strings; tolerate numbers from hand-written files. */
const idOf = (x: Identified): string | undefined => {
  if (typeof x.id === "string" && x.id.length > 0) return x.id;
  if (typeof x.id === "number") return String(x.id);
  return undefined;
};

/** Model name: the DSL identifier when the export carries one, else the id. */
const nameOf = (id: string, properties?: StructurizrProperties): string =>
  properties?.[STRUCTURIZR_DSL_IDENTIFIER] ?? id;

const perspectiveEntries = (
  perspectives: StructurizrPerspectives | undefined,
): [string, StructurizrPerspective][] => {
  if (!perspectives) return [];
  if (Array.isArray(perspectives)) {
    return perspectives
      .filter((p) => typeof p.name === "string")
      .map((p) => [p.name as string, p]);
  }
  return Object.entries(perspectives);
};

/**
 * Composite properties bag: user-defined + `group` + perspectives (as
 * `perspective.<name>`, `perspective.<name>.value` — `""` when absent,
 * as in the DSL loader — and `perspective.<name>.url` when set).
 */
const toProperties = (
  base: StructurizrProperties | undefined,
  group?: string,
  perspectives?: StructurizrPerspectives,
): Element["properties"] => {
  const out: Record<string, string> = {};
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      if (k === STRUCTURIZR_DSL_IDENTIFIER) continue;
      if (typeof v === "string") out[k] = v;
    }
  }
  if (group !== undefined && group.length > 0) out.group = group;
  for (const [name, p] of perspectiveEntries(perspectives)) {
    out[`perspective.${name}`] = p.description;
    out[`perspective.${name}.value`] = p.value ?? "";
    if (p.url !== undefined) out[`perspective.${name}.url`] = p.url;
  }
  if (Object.keys(out).length === 0) return undefined;
  return Object.freeze(out);
};

const isExternal = (x: {
  readonly location?: string;
  readonly tags?: string;
}): boolean =>
  x.location === STRUCTURIZR_LOCATION_EXTERNAL ||
  hasExternalTag(parseCsvTags(x.tags));

interface ElementSource {
  readonly name?: unknown;
  readonly description?: string;
  readonly technology?: string;
  readonly tags?: string;
  readonly url?: string;
  readonly group?: string;
  readonly properties?: StructurizrProperties;
  readonly perspectives?: StructurizrPerspectives;
}

const labelOf = (x: { readonly name?: unknown }, fallback: string): string =>
  typeof x.name === "string" ? x.name : fallback;

const buildElement = (
  x: ElementSource,
  id: string,
  kind: ElementKind,
  external: boolean,
): Element => ({
  name: nameOf(id, x.properties),
  label: labelOf(x, id),
  kind,
  external,
  description: x.description ?? "",
  technology: x.technology,
  tags: parseCsvTags(x.tags),
  relations: [],
  link: x.url,
  properties: toProperties(x.properties, x.group, x.perspectives),
});

const buildBoundary = (
  x: ElementSource,
  id: string,
  kind: Boundary["kind"],
): Boundary => ({
  name: nameOf(id, x.properties),
  label: labelOf(x, id),
  kind,
  description: x.description,
  tags: parseCsvTags(x.tags),
  elementNames: [],
  boundaryNames: [],
  link: x.url,
  properties: toProperties(x.properties, x.group, x.perspectives),
});

const buildRelation = (rel: StructurizrRelationship, to: string): Relation => {
  const tags = parseCsvTags(rel.tags);
  return {
    to,
    description: rel.description,
    technology: rel.technology,
    tags:
      rel.interactionStyle === STRUCTURIZR_INTERACTION_ASYNC
        ? [...tags, STRUCTURIZR_TAG_ASYNC]
        : tags,
    link: rel.url,
    properties: toProperties(rel.properties, undefined, rel.perspectives),
  };
};

interface PendingRelations {
  readonly sourceId: string;
  readonly relationships: readonly StructurizrRelationship[];
}

interface LoadState {
  readonly elements: Element[];
  readonly boundaries: Boundary[];
  readonly rootBoundaryNames: string[];
  readonly issues: ModelIssue[];
  /** Every loaded id → its Model name (element or boundary). */
  readonly idToName: Map<string, string>;
  /** Ids that load as elements → index into `elements`. */
  readonly idToElement: Map<string, number>;
  readonly pending: PendingRelations[];
}

const countNested = (x: {
  readonly containers?: readonly StructurizrContainer[];
  readonly components?: readonly StructurizrComponent[];
}): number =>
  (x.components?.length ?? 0) +
  (x.containers ?? []).reduce((n, c) => n + 1 + countNested(c), 0);

/**
 * Resolve an element's id, or report it and return undefined — an
 * element without an id cannot be the endpoint of a relationship and
 * would otherwise land in the Model under the name "undefined".
 */
const requireId = (
  state: LoadState,
  x: Identified & Parameters<typeof countNested>[0],
  what: string,
): string | undefined => {
  const id = idOf(x);
  if (id !== undefined) return id;
  const label = typeof x.name === "string" ? ` "${x.name}"` : "";
  const nested = countNested(x);
  const also =
    nested > 0 ? ` together with the ${nested} element(s) nested in it` : "";
  state.issues.push({
    kind: "loader-warning",
    source: SOURCE,
    code: "element-missing-id",
    message: `A ${what}${label} has no "id", so relationships cannot refer to it; it was skipped${also}. Re-export the workspace, or give it an id.`,
    ...(typeof x.name === "string" ? { element: x.name } : {}),
  });
  return undefined;
};

const addElement = (
  state: LoadState,
  id: string,
  element: Element,
  relationships: readonly StructurizrRelationship[] | undefined,
): string => {
  state.idToElement.set(id, state.elements.length);
  state.idToName.set(id, element.name);
  state.elements.push(element);
  if (relationships) state.pending.push({ sourceId: id, relationships });
  return element.name;
};

const addBoundary = (
  state: LoadState,
  id: string,
  boundary: Boundary,
  relationships: readonly StructurizrRelationship[] | undefined,
): void => {
  state.idToName.set(id, boundary.name);
  state.boundaries.push(boundary);
  if (relationships) state.pending.push({ sourceId: id, relationships });
};

const loadComponent = (
  state: LoadState,
  c: StructurizrComponent,
  inheritedExternal: boolean,
): string | undefined => {
  const id = requireId(state, c, "component");
  if (id === undefined) return undefined;
  const kind = inferComponentKind(
    c.technology,
    labelOf(c, id),
    parseCsvTags(c.tags),
  );
  const external = inheritedExternal || isExternal(c);
  return addElement(
    state,
    id,
    buildElement(c, id, kind, external),
    c.relationships,
  );
};

/** Returns the container's name and whether it became a boundary. */
const loadContainer = (
  state: LoadState,
  c: StructurizrContainer,
  inheritedExternal: boolean,
): { name: string; boundary: boolean } | undefined => {
  const id = requireId(state, c, "container");
  if (id === undefined) return undefined;
  const external = inheritedExternal || isExternal(c);
  if ((c.components?.length ?? 0) === 0) {
    const kind = inferKindFromTechnology(
      c.technology,
      labelOf(c, id),
      parseCsvTags(c.tags),
    );
    const name = addElement(
      state,
      id,
      buildElement(c, id, kind, external),
      c.relationships,
    );
    return { name, boundary: false };
  }
  const boundary = buildBoundary(c, id, "Container");
  const elementNames: string[] = [];
  for (const component of c.components ?? []) {
    const name = loadComponent(state, component, external);
    if (name !== undefined) elementNames.push(name);
  }
  addBoundary(state, id, { ...boundary, elementNames }, c.relationships);
  return { name: boundary.name, boundary: true };
};

const loadSoftwareSystem = (
  state: LoadState,
  s: StructurizrSoftwareSystem,
): void => {
  const id = requireId(state, s, "software system");
  if (id === undefined) return;
  const external = isExternal(s);
  if ((s.containers?.length ?? 0) === 0) {
    addElement(
      state,
      id,
      buildElement(s, id, "System", external),
      s.relationships,
    );
    return;
  }
  // A system with containers is a boundary — external or not, so its
  // containers and their relationships stay in the Model (an external
  // system's containers are external).
  const boundary = buildBoundary(s, id, "System");
  const elementNames: string[] = [];
  const boundaryNames: string[] = [];
  for (const container of s.containers ?? []) {
    const loaded = loadContainer(state, container, external);
    if (!loaded) continue;
    (loaded.boundary ? boundaryNames : elementNames).push(loaded.name);
  }
  state.rootBoundaryNames.push(boundary.name);
  addBoundary(
    state,
    id,
    { ...boundary, elementNames, boundaryNames },
    s.relationships,
  );
};

const loadPerson = (state: LoadState, p: StructurizrPerson): void => {
  const id = requireId(state, p, "person");
  if (id === undefined) return;
  addElement(
    state,
    id,
    buildElement(p, id, "Person", isExternal(p)),
    p.relationships,
  );
};

const loadCustomElement = (
  state: LoadState,
  e: StructurizrCustomElement,
): void => {
  const id = requireId(state, e, "custom element");
  if (id === undefined) return;
  // The DSL loader maps `element` to a plain Container; `metadata` has
  // no Model field.
  addElement(
    state,
    id,
    buildElement(
      { ...e, technology: undefined },
      id,
      "Container",
      isExternal(e),
    ),
    e.relationships,
  );
};

const collectDeploymentIds = (
  nodes: readonly StructurizrDeploymentNode[] | undefined,
  out: Set<string> = new Set(),
): Set<string> => {
  for (const node of nodes ?? []) {
    const ids = [
      node.id,
      ...(node.infrastructureNodes ?? []).map((n) => n.id),
      ...(node.containerInstances ?? []).map((n) => n.id),
      ...(node.softwareSystemInstances ?? []).map((n) => n.id),
    ];
    for (const id of ids) if (id !== undefined) out.add(String(id));
    collectDeploymentIds(node.children, out);
  }
  return out;
};

const warn = (
  state: LoadState,
  code: string,
  message: string,
  element: string,
): void => {
  state.issues.push({
    kind: "loader-warning",
    source: SOURCE,
    code,
    message,
    element,
  });
};

const applyRelationships = (
  state: LoadState,
  deploymentIds: ReadonlySet<string>,
): void => {
  for (const { sourceId, relationships } of state.pending) {
    // Implied relationships (`linkedRelationshipId`) are Structurizr's
    // own roll-ups of the authored ones — skip them, as the DSL does.
    const authored = relationships.filter((r) => !r.linkedRelationshipId);
    const sourceName = state.idToName.get(sourceId) ?? sourceId;
    const index = state.idToElement.get(sourceId);
    const added: Relation[] = [];
    for (const rel of authored) {
      const destinationId = String(rel.destinationId);
      const destinationName = state.idToName.get(destinationId);
      if (index === undefined) {
        warn(
          state,
          "relationship-source-not-represented",
          boundaryRelationMessage(
            "source",
            sourceName,
            sourceName,
            destinationName ?? destinationId,
          ),
          sourceName,
        );
        continue;
      }
      if (deploymentIds.has(destinationId)) {
        warn(
          state,
          "relationship-to-deployment-element",
          `Relationship "${sourceName} -> ${destinationId}" was dropped: its destination is a deployment element (deployment node, infrastructure node or instance). aact checks the C4 static model only, and deployment views are out of its scope.`,
          sourceName,
        );
        continue;
      }
      if (
        destinationName !== undefined &&
        !state.idToElement.has(destinationId)
      ) {
        warn(
          state,
          "relationship-destination-not-represented",
          boundaryRelationMessage(
            "destination",
            destinationName,
            sourceName,
            destinationName,
          ),
          sourceName,
        );
        continue;
      }
      added.push(buildRelation(rel, destinationName ?? destinationId));
    }
    if (index !== undefined && added.length > 0) {
      const source = state.elements[index];
      state.elements[index] = {
        ...source,
        relations: [...source.relations, ...added],
      };
    }
  }
};

/**
 * Structurizr names a workspace declared without a name or description
 * `"Name"` / `"Description"` (`new Workspace("Name", "Description")`)
 * and exports those placeholders. They are not the author's metadata —
 * the DSL loader leaves them unset — so treat them as absent.
 */
const PLACEHOLDER = { name: "Name", description: "Description" } as const;

const metadataValue = (
  value: unknown,
  placeholder: string,
): string | undefined =>
  typeof value === "string" && value.length > 0 && value !== placeholder
    ? value
    : undefined;

const workspaceMetadata = (
  workspace: StructurizrWorkspace,
): WorkspaceMetadata | undefined => {
  const name = metadataValue(workspace.name, PLACEHOLDER.name);
  const description = metadataValue(
    workspace.description,
    PLACEHOLDER.description,
  );
  if (name === undefined && description === undefined) return undefined;
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
  };
};

const describe = (value: unknown): string => {
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value === "object" ? "an object" : typeof value;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const shapeError = (path: string, expected: string, value: unknown): Error =>
  new Error(
    `Invalid Structurizr workspace: "${path}" must be ${expected}, got ${describe(value)}.`,
  );

/** Check that `holder[key]`, when present, is an array of objects. */
const checkList = (
  holder: Record<string, unknown>,
  key: string,
  path: string,
  each?: (item: Record<string, unknown>, itemPath: string) => void,
): void => {
  const value = holder[key];
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw shapeError(`${path}.${key}`, "an array", value);
  }
  for (const [i, item] of (value as unknown[]).entries()) {
    const itemPath = `${path}.${key}[${i}]`;
    if (!isRecord(item)) throw shapeError(itemPath, "an object", item);
    each?.(item, itemPath);
  }
};

const checkElement =
  (...nested: string[]) =>
  (item: Record<string, unknown>, path: string): void => {
    checkList(item, "relationships", path);
    if (nested.length > 0) {
      checkList(item, nested[0], path, checkElement(...nested.slice(1)));
    }
  };

const checkDeploymentNode = (
  node: Record<string, unknown>,
  path: string,
): void => {
  checkList(node, "children", path, checkDeploymentNode);
  checkList(node, "infrastructureNodes", path);
  checkList(node, "containerInstances", path);
  checkList(node, "softwareSystemInstances", path);
};

/**
 * Structural check of the parsed JSON before the walk, so a malformed
 * file fails with the JSON path at fault instead of a TypeError (or,
 * worse, a model built from a string's characters).
 */
const assertWorkspaceShape: (
  value: unknown,
) => asserts value is StructurizrWorkspace = (value) => {
  if (!isRecord(value)) throw shapeError("(root)", "an object", value);
  const model = value.model;
  if (!isRecord(model)) throw shapeError("model", "an object", model);
  checkList(model, "people", "model", checkElement());
  checkList(
    model,
    "softwareSystems",
    "model",
    checkElement("containers", "components"),
  );
  checkList(model, "customElements", "model", checkElement());
  checkList(model, "deploymentNodes", "model", checkDeploymentNode);
};

export const workspaceToModel = (workspace: unknown): ModelBuildResult => {
  assertWorkspaceShape(workspace);
  const state: LoadState = {
    elements: [],
    boundaries: [],
    rootBoundaryNames: [],
    issues: [],
    idToName: new Map(),
    idToElement: new Map(),
    pending: [],
  };
  const model = workspace.model;
  for (const person of model.people ?? []) loadPerson(state, person);
  for (const system of model.softwareSystems ?? []) {
    loadSoftwareSystem(state, system);
  }
  for (const element of model.customElements ?? []) {
    loadCustomElement(state, element);
  }
  applyRelationships(state, collectDeploymentIds(model.deploymentNodes));

  const workspaceMeta = workspaceMetadata(workspace);
  return buildModel({
    elements: state.elements,
    boundaries: state.boundaries,
    rootBoundaryNames: state.rootBoundaryNames,
    ...(workspaceMeta ? { workspace: workspaceMeta } : {}),
    preIssues: state.issues,
  });
};
