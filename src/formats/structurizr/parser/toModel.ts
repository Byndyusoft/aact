/**
 * AST → Model mapping for the Structurizr DSL chevrotain parser.
 *
 * Maps every AST node the parser emits (workspace metadata + model
 * elements + body statements + relationships + directives) into the
 * canonical `Model` shape. Source positions captured by the lexer
 * propagate to `sourceLocation` on every Container / Boundary /
 * Relation that lands in the Model.
 *
 * Out of scope, tracked in grammar.md "Remaining gaps":
 *   - Archetype alias usage (`db myDb "Orders"` shorthand) and
 *     default propagation
 */

import type {
  Boundary,
  Element,
  ElementKind,
  Model,
  ModelIssue,
  Relation,
  SourceLocation,
} from "../../../model";
import { buildModel } from "../../../model";
import {
  inferComponentKind,
  inferKindFromTechnology,
} from "../../_shared/kindHeuristics";
import type { LoadResult } from "../../types";
import { boundaryRelationMessage } from "../boundaryRelation";
import { hasExternalTag } from "../types";
import type {
  ElementBodyNode,
  ElementNode,
  ModelChildNode,
  ModelNode,
  PerspectiveEntry,
  RelationshipBodyNode,
  RelationshipNode,
  ReopenNode,
  SelectorNode,
  WorkspaceNode,
} from "./ast";
import type { SelectableRelation } from "./selectors";
import {
  byCanonicalName,
  relationsByCanonicalName,
  select,
  selectables,
  SelectorError,
} from "./selectors";

const STRUCTURIZR_LOADER = "structurizr";
type IdentifierScope = "flat" | "hierarchical";

interface IdentifierContext {
  readonly scope: IdentifierScope;
  readonly map: Map<string, string>;
  /** Lower-cased identifiers of elements aact dropped (declared where
   * neither Structurizr nor aact can place them) → the reason, so a
   * relationship to them is reported accurately. */
  readonly dropped: Map<string, string>;
  /** Lower-cased group identifiers → names of the members. */
  readonly groups: Map<string, readonly string[]>;
  /** Lower-cased relationship identifiers → where to find the relation. */
  readonly relations: Map<string, RelationKey>;
  /** Names of custom elements, which the Model keeps as containers. */
  readonly custom: Set<string>;
}

/** A relation keeps its source location object through every edit. */
interface RelationKey {
  readonly from: string;
  readonly at: SourceLocation;
}

/**
 * Convert a parsed Workspace AST into a `LoadResult`. Today the Model
 * contains the elements, body-statement data, and explicit relations
 * the parser recognises. `LoadResult.raw` (opaque blocks) and
 * ModelIssues (deployment family, hard-removed constructs) land in
 * later passes.
 */
export const toModel = (workspace: WorkspaceNode, base?: Model): LoadResult => {
  const containers: Element[] = Object.values(base?.elements ?? {});
  const boundaries: Boundary[] = Object.values(base?.boundaries ?? {});

  // Identifier index — declaration site → element name. We rely on this
  // to resolve relationship endpoints against assigned identifiers
  // (`api = container "..."` → `api` resolves to the container's name
  // = "API"). When no `assignedIdentifier` exists, the element's
  // user-visible `name` doubles as the lookup key.
  const identifiers: IdentifierContext = {
    scope: identifierScope(workspace),
    map: new Map(
      [...boundaries, ...containers].map((e) => [e.name.toLowerCase(), e.name]),
    ),
    dropped: new Map<string, string>(),
    groups: new Map(),
    relations: new Map(),
    custom: new Set(),
  };

  // Parser-emitted issues. Collisions on identifier registration land
  // here so the linter can surface them through `LoadResult.issues`
  // without disturbing the structural model.
  const parserIssues: ModelIssue[] = collectWorkspaceIssues(workspace);

  // Reference parser reads `structurizr.groupSeparator` from the
  // model's `properties { ... }` block before walking the body —
  // nested groups need it to compose dotted names (`Outer/Inner`).
  // Without a separator, the reference simply concatenates names
  // (effectively no join); we mirror that by leaving the separator
  // undefined and falling back to the innermost name.
  const groupSeparator = readGroupSeparator(workspace);

  for (const model of pickModels(workspace)) {
    for (const child of model.children) {
      collectModelChild(
        child,
        containers,
        boundaries,
        identifiers,
        undefined,
        parserIssues,
        { groupSeparator, ...MODEL_SCOPE },
      );
    }
  }

  dropBoundaryDestinations(containers, boundaries, parserIssues);
  if (impliedRelationshipsEnabled(workspace)) {
    applyImpliedRelationships(containers, boundaries);
    // Implied edges climb to every ancestor, so most of them end at a
    // boundary. The author never wrote those, so drop them quietly
    // instead of reporting relations to unknown elements.
    dropBoundaryDestinations(containers, boundaries);
  }

  const built = buildModel({
    elements: containers,
    boundaries,
    rootBoundaryNames: findRootBoundaryNames(boundaries),
    workspace: workspaceMetadata(workspace, base),
  });
  return {
    model: built.model,
    issues: [...parserIssues, ...built.issues],
  };
};

/**
 * Remove relations whose destination maps to a Boundary — see
 * `boundaryRelationMessage`. With `issues`, each dropped relation is
 * reported.
 */
const dropBoundaryDestinations = (
  containers: Element[],
  boundaries: readonly Boundary[],
  issues?: ModelIssue[],
): void => {
  const boundaryNames = new Set(boundaries.map((b) => b.name));
  for (const [i, c] of containers.entries()) {
    const kept = c.relations.filter((r) => !boundaryNames.has(r.to));
    if (kept.length === c.relations.length) continue;
    for (const r of c.relations) {
      if (!boundaryNames.has(r.to)) continue;
      issues?.push({
        kind: "loader-warning",
        source: "structurizr",
        code: "relationship-destination-not-represented",
        message: boundaryRelationMessage("destination", r.to, c.name, r.to),
        element: c.name,
      });
    }
    containers[i] = { ...c, relations: kept };
  }
};

/**
 * Name → index lookup over the builder's `containers` / `boundaries`
 * arrays, which every relationship, reopen and implied edge consults —
 * a linear `find` there made loading O(relations × elements). The
 * arrays only grow by `push`, and in-place replacements keep the name,
 * so the index catches up lazily with whatever was appended. First
 * occurrence wins, matching `Array.find`.
 */
const nameIndexes = new WeakMap<
  readonly { readonly name: string }[],
  { readonly map: Map<string, number>; scanned: number }
>();

const indexByName = (
  items: readonly { readonly name: string }[],
  name: string,
): number => {
  let entry = nameIndexes.get(items);
  if (!entry) {
    entry = { map: new Map(), scanned: 0 };
    nameIndexes.set(items, entry);
  }
  for (; entry.scanned < items.length; entry.scanned++) {
    const key = items[entry.scanned].name;
    if (!entry.map.has(key)) entry.map.set(key, entry.scanned);
  }
  return entry.map.get(name) ?? -1;
};

const identifierScope = (workspace: WorkspaceNode): IdentifierScope => {
  let scope: IdentifierScope = "flat";
  for (const node of workspace.body) {
    if (node.kind === "identifiers") scope = node.scope;
    if (node.kind !== "model") continue;
    for (const child of node.children) {
      if (child.kind === "identifiers") scope = child.scope;
    }
  }
  return scope;
};

const collectWorkspaceIssues = (workspace: WorkspaceNode): ModelIssue[] => {
  const issues: ModelIssue[] = [];
  if (workspace.extendsTarget) {
    issues.push({
      kind: "loader-warning",
      source: STRUCTURIZR_LOADER,
      code: "extends-not-expanded",
      message: `workspace extends "${workspace.extendsTarget.value}" was not expanded: aact does not download workspaces, so it loaded only local definitions. Save the parent next to this file and extend the local copy.`,
    });
  }
  for (const node of workspace.body) {
    if (node.kind === "include") {
      issues.push(includeNotExpandedIssue(node.target.value));
    }
    if (node.kind !== "model") continue;
    for (const child of node.children) {
      if (child.kind === "include") {
        issues.push(includeNotExpandedIssue(child.target.value));
      }
    }
  }
  return issues;
};

const includeNotExpandedIssue = (target: string): ModelIssue => ({
  kind: "loader-warning",
  source: STRUCTURIZR_LOADER,
  code: "include-not-expanded",
  message: `!include "${target}" was parsed but not expanded; definitions from the included source are absent from the aact Model.`,
});

const findRootBoundaryNames = (boundaries: readonly Boundary[]): string[] => {
  const nested = new Set<string>();
  for (const boundary of boundaries) {
    for (const child of boundary.boundaryNames) {
      nested.add(child);
    }
  }
  return boundaries.map((b) => b.name).filter((name) => !nested.has(name));
};

/**
 * Surface workspace-level metadata from the AST so the Model carries
 * `Workspace.getName()` / `getDescription()` info the reference
 * parser exposes. Header positionals (`workspace "Name" "Desc"`)
 * are the base values; workspace-body `name "..."` / `description
 * "..."` overrides win (last-wins) per
 * `WorkspaceParser.parseName` / `parseDescription`. Returns undefined
 * when nothing useful was set so the Model object stays terse.
 */
const workspaceMetadata = (
  workspace: WorkspaceNode,
  base: Model | undefined,
):
  | { name?: string; description?: string; extendsTarget?: string }
  | undefined => {
  const meta: { name?: string; description?: string; extendsTarget?: string } =
    { ...base?.workspace };
  if (workspace.name) meta.name = workspace.name.value;
  if (workspace.description) meta.description = workspace.description.value;
  for (const node of workspace.body) {
    if (node.kind === "nameOverride") meta.name = node.value.value;
    else if (node.kind === "descriptionOverride")
      meta.description = node.value.value;
  }
  if (workspace.extendsTarget)
    meta.extendsTarget = workspace.extendsTarget.value;
  if (Object.keys(meta).length === 0) return undefined;
  return meta;
};

/**
 * Walk every model block looking for a `structurizr.groupSeparator`
 * property entry. Reference parser exposes this as the join string
 * for nested group names (`group "Outer" { group "Inner" { ... } }`
 * becomes `properties.group = "Outer/Inner"` when separator is `/`).
 */
const readGroupSeparator = (workspace: WorkspaceNode): string | undefined => {
  for (const model of pickModels(workspace)) {
    for (const child of model.children) {
      if (child.kind !== "properties") continue;
      for (const entry of child.entries) {
        if (entry.key.value === "structurizr.groupSeparator") {
          return entry.value.value;
        }
      }
    }
  }
  return undefined;
};

/**
 * Context that travels alongside collectModelChild / handleElement /
 * handleGroup: what the enclosing scope passes down to the elements
 * declared in it. Threaded by value so deep nesting doesn't
 * accidentally mutate a shared parent.
 */
interface WalkContext {
  readonly groupSeparator: string | undefined;
  /** Group the next element is a direct member of. Structurizr sets
   * `group` only on direct members, so it resets when the walk enters
   * an element body. */
  readonly currentGroupPath: string | undefined;
  /** Element whose body is being walked — undefined at model scope,
   * `"reopen"` inside a reopen body (the target kind is not tracked). */
  readonly parent:
    | { readonly kind: ElementNode["kind"] | "reopen"; readonly name: string }
    | undefined;
  /** True inside an external software system or container: its
   * descendants are external too. */
  readonly inheritedExternal: boolean;
}

const MODEL_SCOPE: Omit<WalkContext, "groupSeparator"> = {
  currentGroupPath: undefined,
  parent: undefined,
  inheritedExternal: false,
};

/**
 * Walk every model block and look for an `!impliedRelationships true`
 * directive. The reference parser supports several strategy strings,
 * but the linter only needs the simple boolean `true` case today —
 * the default strategy is no-op and FQCN strategies are out of scope.
 */
const impliedRelationshipsEnabled = (workspace: WorkspaceNode): boolean => {
  for (const model of pickModels(workspace)) {
    for (const child of model.children) {
      if (
        child.kind === "impliedRelationships" &&
        child.value.value === "true"
      ) {
        return true;
      }
    }
  }
  return false;
};

/**
 * Apply the reference parser's
 * `CreateImpliedRelationshipsUnlessAnyRelationshipExistsStrategy`:
 *
 *   for every existing relation (source → destination):
 *     for every ancestor of source S' (S' != source, walking up boundaries):
 *       for every ancestor of destination D' (D' != destination):
 *         add an implied relation S' → D' inheriting the original
 *         description and technology, with empty tags — unless an
 *         identical relation already exists between S' and D'.
 *
 * Boundaries can have child containers (`Boundary.elementNames`)
 * and child boundaries (`Boundary.boundaryNames`); the parent chain
 * is reversed by scanning every boundary once.
 */
const applyImpliedRelationships = (
  containers: Element[],
  boundaries: Boundary[],
): void => {
  // Build a child-name → parent-name index for both containers and
  // boundaries. Boundaries are also Model elements in the reference;
  // we treat them as containers for the purpose of edge attachment
  // and add the implied edge by inserting a synthesized leaf if the
  // ancestor itself isn't a Container today.
  const parentOf = new Map<string, string>();
  for (const b of boundaries) {
    for (const c of b.elementNames) parentOf.set(c, b.name);
    for (const nested of b.boundaryNames) parentOf.set(nested, b.name);
  }

  const ancestorsOf = (name: string): readonly string[] => {
    const out: string[] = [];
    let cur = parentOf.get(name);
    while (cur) {
      out.push(cur);
      cur = parentOf.get(cur);
    }
    return out;
  };

  const relationExists = (
    fromName: string,
    toName: string,
    description: string | undefined,
  ): boolean => {
    const i = indexByName(containers, fromName);
    if (i === -1) return false;
    const c = containers[i];
    return c.relations.some(
      (r) => r.to === toName && r.description === description,
    );
  };

  // Snapshot the existing explicit relations BEFORE we start mutating,
  // so implied edges don't trigger further implied edges.
  type SourceRel = {
    sourceName: string;
    rel: Relation;
  };
  const seeds: SourceRel[] = [];
  for (const c of containers) {
    for (const rel of c.relations) {
      seeds.push({ sourceName: c.name, rel });
    }
  }

  for (const { sourceName, rel } of seeds) {
    const srcAncestors = ancestorsOf(sourceName);
    const dstAncestors = ancestorsOf(rel.to);
    // Pairs include (ancestor, dest), (source, ancestor), and
    // (ancestor, ancestor), excluding the original (source, dest).
    const pairs: { from: string; to: string }[] = [];
    for (const sa of srcAncestors) pairs.push({ from: sa, to: rel.to });
    for (const da of dstAncestors) pairs.push({ from: sourceName, to: da });
    for (const sa of srcAncestors) {
      for (const da of dstAncestors) {
        pairs.push({ from: sa, to: da });
      }
    }
    for (const { from, to } of pairs) {
      if (from === to) continue;
      if (relationExists(from, to, rel.description)) continue;
      const idx = indexByName(containers, from);
      if (idx === -1) continue;
      const impliedRel: Relation = {
        to,
        description: rel.description,
        technology: rel.technology,
        tags: [], // implied relations have empty tags per reference
        sourceLocation: rel.sourceLocation,
      };
      containers[idx] = {
        ...containers[idx],
        relations: [...containers[idx].relations, impliedRel],
      };
    }
  }
};

/** Workspaces have at most one model block, but the AST permits MANY
 * for forward-compatibility. */
const pickModels = (workspace: WorkspaceNode): readonly ModelNode[] =>
  workspace.body.filter((b): b is ModelNode => b.kind === "model");

/**
 * Visit a model body child. Elements become Containers or Boundaries;
 * relationships go onto the source Container's `relations[]`. Nested
 * elements recurse with the parent's name pushed into the relationship
 * `resolutionScope`.
 */
const ELEMENT_KINDS = new Set([
  "person",
  "softwareSystem",
  "container",
  "component",
  "group",
  "element",
]);

type BodyStatementNode = Exclude<
  ElementBodyNode,
  ElementNode | RelationshipNode | SelectorNode
>;

type AggregateBodyStatementNode =
  | BodyStatementNode
  | Extract<ElementNode, { kind: "group" }>;

const isGroupPropertyStatement = (
  node: ElementBodyNode,
): node is Extract<ElementNode, { kind: "group" }> =>
  node.kind === "group" && node.members.length === 0;

const isStructuralElementNode = (node: ElementBodyNode): node is ElementNode =>
  ELEMENT_KINDS.has(node.kind) && !isGroupPropertyStatement(node);

const collectModelChild = (
  child: ModelChildNode,
  containers: Element[],
  boundaries: Boundary[],
  identifiers: IdentifierContext,
  parentIdentifierPath: string | undefined,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  if (child.kind === "relationship") {
    handleRelationship(child, containers, identifiers, parserIssues);
    return;
  }
  if (child.kind === "reopen") {
    handleReopen(child, containers, boundaries, identifiers, parserIssues, ctx);
    return;
  }
  if (child.kind === "selector") {
    handleSelector(
      child,
      { containers, boundaries, identifiers, issues: parserIssues },
      parentIdentifierPath,
      ctx,
    );
    return;
  }
  if (ELEMENT_KINDS.has(child.kind)) {
    handleElement(
      child as ElementNode,
      containers,
      boundaries,
      identifiers,
      parentIdentifierPath,
      parserIssues,
      ctx,
    );
  }
  // Directives (include / const / var / identifiers /
  // impliedRelationships) and `infoIssueBlock` diagnostics are present
  // in the AST today but don't yet feed into the Model — they'll land
  // alongside `LoadResult.raw` and ModelIssue wiring.
};

/**
 * Convert an element AST node into either a Container or a Boundary
 * (softwareSystem → System_Boundary; container with nested components →
 * Container_Boundary; otherwise → Container).
 *
 * Simplification: every leaf element becomes a Container with the
 * appropriate `kind`. softwareSystem at model scope becomes a Boundary
 * if it has nested containers; otherwise a System Container.
 */
/**
 * `GroupNode` has `members` instead of `body` — handle separately.
 * Non-empty group blocks are visual wrappers whose members are inlined
 * at the current scope. Empty group statements inside an element body
 * are grouping properties and are consumed by aggregateBody.
 */
const elementChildren = (
  element: ElementNode,
): readonly (ElementNode | RelationshipNode)[] => {
  if (element.kind === "group") {
    return element.members.filter((m) => m.kind !== "selector");
  }
  const out: (ElementNode | RelationshipNode)[] = [];
  for (const item of element.body) {
    if (item.kind === "relationship" || isStructuralElementNode(item)) {
      out.push(item);
    }
  }
  return out;
};

const handleGroup = (
  group: Extract<ElementNode, { kind: "group" }>,
  containers: Element[],
  boundaries: Boundary[],
  identifiers: IdentifierContext,
  parentIdentifierPath: string | undefined,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  // Compose the group path. With a `structurizr.groupSeparator`
  // property, nested groups join their names — `group "Outer" {
  // group "Inner" { … } }` tags inner elements as
  // `Outer<sep>Inner`. Without the separator the reference parser
  // does not join (it would error in deployment contexts but is
  // lenient here); we mirror by falling back to the innermost name.
  const composedGroupName =
    ctx.currentGroupPath && ctx.groupSeparator
      ? `${ctx.currentGroupPath}${ctx.groupSeparator}${group.name.value}`
      : group.name.value;
  const nestedCtx: WalkContext = {
    ...ctx,
    currentGroupPath: composedGroupName,
  };

  for (const member of group.members) {
    if (member.kind === "relationship") {
      handleRelationship(
        member,
        containers,
        identifiers,
        parserIssues,
        undefined,
        parentIdentifierPath,
      );
    } else if (member.kind === "selector") {
      handleSelector(
        member,
        { containers, boundaries, identifiers, issues: parserIssues },
        parentIdentifierPath,
        nestedCtx,
      );
    } else {
      handleElement(
        member,
        containers,
        boundaries,
        identifiers,
        parentIdentifierPath,
        parserIssues,
        nestedCtx,
      );
    }
  }
  if (group.assignedIdentifier) {
    identifiers.groups.set(
      group.assignedIdentifier.name.toLowerCase(),
      declaredNames(group, parentIdentifierPath, identifiers),
    );
  }
  // Members pick the group up from `nestedCtx` (see `withGroup`):
  // only direct members carry it, matching Structurizr, which does
  // not stamp `group` on the containers of a grouped software system.
};

/**
 * Add the enclosing group to an element's properties. An explicit
 * `group "<name>"` statement in the element body wins.
 */
const withGroup = (
  properties: Record<string, string> | undefined,
  groupPath: string | undefined,
): Record<string, string> | undefined => {
  if (groupPath === undefined || properties?.group !== undefined) {
    return properties;
  }
  return { ...properties, group: groupPath };
};

/**
 * Walk an `ElementNode` (or anything in a children list) and return
 * the concrete element / boundary nodes that should appear on the
 * enclosing boundary's `elementNames` / `boundaryNames`. For a group
 * this means flattening nested members; for an actual element it
 * yields the node itself. Relationships are filtered upstream and
 * never reach this helper.
 */
const flattenGroupTargets = (
  node: ElementNode | RelationshipNode | SelectorNode,
): readonly Exclude<ElementNode, { kind: "group" }>[] => {
  if (node.kind === "relationship" || node.kind === "selector") return [];
  if (node.kind !== "group") {
    return [node];
  }
  const out: ReturnType<typeof flattenGroupTargets>[number][] = [];
  for (const member of node.members) {
    out.push(...flattenGroupTargets(member));
  }
  return out;
};

/** Model names of the elements `node` declares directly, groups
 *  flattened. Only valid once `node` has been collected. */
const declaredNames = (
  node: ElementNode | RelationshipNode,
  parentPath: string | undefined,
  identifiers: IdentifierContext,
): string[] =>
  flattenGroupTargets(node).map((real) => {
    const lookup = real.assignedIdentifier?.name ?? real.name.value;
    const path = parentPath ? `${parentPath}.${lookup}` : lookup;
    return (
      identifiers.map.get(path.toLowerCase()) ??
      identifiers.map.get(lookup.toLowerCase()) ??
      lookup
    );
  });

const handleBoundary = (
  element: Extract<ElementNode, { kind: "softwareSystem" | "container" }>,
  children: readonly (ElementNode | RelationshipNode)[],
  containers: Element[],
  boundaries: Boundary[],
  identifiers: IdentifierContext,
  selfIdentifierPath: string,
  name: string,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  const displayName = element.name.value;
  const agg = aggregateBody(element);
  const childCtx: WalkContext = {
    groupSeparator: ctx.groupSeparator,
    currentGroupPath: undefined,
    parent: { kind: element.kind, name },
    inheritedExternal: ctx.inheritedExternal || hasExternalTag(agg.tags),
  };
  const childContainerNames: string[] = [];
  const childBoundaryNames: string[] = [];
  for (const child of children) {
    if (child.kind === "relationship") continue;
    collectModelChild(
      child,
      containers,
      boundaries,
      identifiers,
      selfIdentifierPath,
      parserIssues,
      childCtx,
    );
    // `group "Name" { … }` is a logical grouping, not a Model entity —
    // its members already landed in `containers` / `boundaries` via
    // `collectModelChild` above. Pushing the group's display name
    // onto `elementNames` would create a dangling reference that
    // `validateModel` correctly flags as `elementInBoundaryNotInModel`.
    // Flatten group members recursively instead so the boundary's
    // `elementNames` / `boundaryNames` describe what's actually in
    // the Model.
    for (const nested of declaredNames(
      child,
      selfIdentifierPath,
      identifiers,
    )) {
      if (indexByName(boundaries, nested) === -1) {
        childContainerNames.push(nested);
      } else {
        childBoundaryNames.push(nested);
      }
    }
  }
  for (const child of children) {
    if (child.kind === "relationship") {
      handleRelationship(
        child,
        containers,
        identifiers,
        parserIssues,
        name,
        selfIdentifierPath,
      );
    }
  }
  // Aggregate the parent element's own body statements onto the
  // Boundary. The reference parser treats softwareSystem/container
  // promoted to a boundary as the same element with the same
  // description/tags/url/properties — body statements should not
  // disappear just because the element gained nested children.
  boundaries.push({
    name,
    label: displayName,
    kind: element.kind === "softwareSystem" ? "System" : "Container",
    description: agg.description,
    tags: agg.tags,
    elementNames: childContainerNames,
    boundaryNames: childBoundaryNames,
    link: agg.link,
    properties: withGroup(agg.properties, ctx.currentGroupPath),
    sourceLocation: element.range,
  });
};

/**
 * Aggregate body statements (description / technology / tags / tag /
 * url / properties / perspectives) into Container field values. Body
 * statements OVERRIDE header positional values per the reference parser
 * (each `description "X"` call replaces the previous value).
 */
const aggregateBody = (
  element: Exclude<ElementNode, { kind: "group" }>,
): {
  description: string | undefined;
  technology: string | undefined;
  tags: string[];
  link: string | undefined;
  properties: Record<string, string> | undefined;
} => {
  let description: string | undefined =
    element.kind === "person" ||
    element.kind === "softwareSystem" ||
    element.kind === "container" ||
    element.kind === "component" ||
    element.kind === "element"
      ? element.headerDescription?.value
      : undefined;
  let technology: string | undefined =
    element.kind === "container" || element.kind === "component"
      ? element.headerTechnology?.value
      : undefined;
  // Only user-authored tags land in the Model. The reference parser
  // stamps implicit styling tags ("Element" plus a kind tag) on every
  // element, but those duplicate the typed `kind` field and no rule
  // reads them — keeping them out makes `Model.tags` uniform with the
  // PlantUML / kubernetes / compose loaders. The generator re-derives
  // the DSL keyword from `kind`, so round-trips stay faithful.
  const tags: string[] = [];
  if (element.headerTags?.value)
    tags.push(...splitTags(element.headerTags.value));
  let link: string | undefined;
  let properties: Record<string, string> | undefined;

  for (const item of element.body) {
    switch (item.kind) {
      case "description": {
        description = item.value.value;
        break;
      }
      case "technology": {
        technology = item.value.value;
        break;
      }
      case "tags": {
        tags.push(...splitTags(item.value.value));
        break;
      }
      case "tag": {
        // `tag` is an alias for `tags` in the reference; same split.
        tags.push(...splitTags(item.value.value));
        break;
      }
      case "url": {
        link = item.value.value;
        break;
      }
      case "properties": {
        properties = properties ?? {};
        for (const entry of item.entries) {
          properties[entry.key.value] = entry.value.value;
        }

        break;
      }
      case "perspectives": {
        properties = withPerspectives(properties, item.entries);

        break;
      }
      case "group": {
        // `<element> { group "<name>" }` (no `{ }` block on the
        // group) — reference parser treats this as a property
        // assignment: `Component.properties.group = "<name>"`
        // (StructurizrDslParser.java:690-691). The visitor surfaces
        // the group statement as a GroupNode in the body; when its
        // `members` array is empty, it's the property-statement form.
        if (item.members.length === 0) {
          properties = properties ?? {};
          properties.group = item.name.value;
        }
        break;
      }
      // No default
    }
  }
  // De-dupe tags while preserving order.
  const seen = new Set<string>();
  const dedupedTags = tags.filter((t) =>
    seen.has(t) ? false : (seen.add(t), true),
  );
  return { description, technology, tags: dedupedTags, link, properties };
};

const handleLeaf = (
  element: Exclude<ElementNode, { kind: "group" }>,
  children: readonly (ElementNode | RelationshipNode)[],
  containers: Element[],
  identifiers: IdentifierContext,
  name: string,
  parentIdentifierPath: string | undefined,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  const displayName = element.name.value;
  const agg = aggregateBody(element);
  const kind = kindFromLeaf(element, agg.technology, agg.tags);
  const external = ctx.inheritedExternal || hasExternalTag(agg.tags);
  if (element.kind === "element") identifiers.custom.add(name);
  dropNestedElements(element, name, children, identifiers, parserIssues);
  containers.push({
    name,
    label: displayName,
    kind,
    external,
    description: agg.description ?? "",
    tags: agg.tags,
    technology: agg.technology,
    relations: [],
    link: agg.link,
    properties: withGroup(agg.properties, ctx.currentGroupPath),
    sourceLocation: element.range,
  });
  for (const child of children) {
    if (child.kind === "relationship") {
      handleRelationship(
        child,
        containers,
        identifiers,
        parserIssues,
        name,
        parentIdentifierPath,
      );
    }
  }
};

const handleElement = (
  element: ElementNode,
  containers: Element[],
  boundaries: Boundary[],
  identifiers: IdentifierContext,
  parentIdentifierPath: string | undefined,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  if (element.kind === "group") {
    handleGroup(
      element,
      containers,
      boundaries,
      identifiers,
      parentIdentifierPath,
      parserIssues,
      ctx,
    );
    return;
  }

  const displayName = element.name.value;
  // Container.name is the DSL identifier (the short id authors write
  // in source — `orders_crud = container "Orders CRUD"` gives name
  // `orders_crud` and label `Orders CRUD`). Matches the Model JSDoc
  // contract: "PlantUML alias / Structurizr structurizr.dsl.identifier".
  // When the user omits the `id =` prefix, the display name doubles
  // as the identifier.
  reportStructurizrIncompatible(element, ctx, parserIssues);
  const lookupKey = element.assignedIdentifier?.name ?? displayName;
  const selfIdentifierPath = parentIdentifierPath
    ? `${parentIdentifierPath}.${lookupKey}`
    : lookupKey;
  const modelName =
    identifiers.scope === "hierarchical" ? selfIdentifierPath : lookupKey;
  // Reference parser's `IdentifiersRegister.register` throws when the
  // same identifier is bound to two distinct elements. We detect this
  // separately from the resolution map (which holds id→id) by
  // checking whether a Container/Boundary with this name already
  // exists. Surface the collision as a ModelIssue so the linter
  // warns without aborting the parse — last-write-wins keeps the
  // most recent element as the resolution target.
  // Case-insensitive: `IdentifiersRegister.getElement` does
  // equalsIgnoreCase, so `BANK` colliding with `bank` registers as a
  // duplicate too. Checking identifierMap.has on the lowercased key
  // catches that — identifierMap is populated only by handleElement,
  // not by reopen, so reopens don't trigger false positives.
  const registrationKey =
    identifiers.scope === "hierarchical" ? selfIdentifierPath : lookupKey;
  const alreadyRegistered = identifiers.map.has(registrationKey.toLowerCase());
  if (alreadyRegistered) {
    parserIssues.push({
      kind: "duplicate-identifier",
      identifier: registrationKey,
    });
  }
  // Keys are stored lowercased and looked up lowercased to mirror the
  // reference parser's equalsIgnoreCase identifier resolution. The
  // mapped value is the canonical identifier itself (the
  // Model.elements key) — relations / reopens resolve to that.
  identifiers.map.set(registrationKey.toLowerCase(), modelName);
  if (identifiers.scope === "hierarchical" && !parentIdentifierPath) {
    identifiers.map.set(lookupKey.toLowerCase(), modelName);
  }

  const children = elementChildren(element);
  const nestedElements = children.filter(
    (c): c is ElementNode => c.kind !== "relationship",
  );
  const isBoundary =
    (element.kind === "softwareSystem" || element.kind === "container") &&
    nestedElements.length > 0;

  if (isBoundary) {
    handleBoundary(
      element,
      children,
      containers,
      boundaries,
      identifiers,
      selfIdentifierPath,
      modelName,
      parserIssues,
      ctx,
    );
  } else {
    handleLeaf(
      element,
      children,
      containers,
      identifiers,
      modelName,
      parentIdentifierPath,
      parserIssues,
      ctx,
    );
  }
  // Once the element itself is in the model, so that an expression can
  // name it.
  handleSelectorsIn(
    element.body,
    { containers, boundaries, identifiers, issues: parserIssues },
    selfIdentifierPath,
    ctx.groupSeparator,
  );
};

const kindFromLeaf = (
  element: Exclude<ElementNode, { kind: "group" }>,
  technology: string | undefined,
  tags: readonly string[],
): ElementKind => {
  if (element.kind === "container") {
    return inferKindFromTechnology(technology, element.name.value, tags);
  }
  if (element.kind === "component") {
    return inferComponentKind(technology, element.name.value, tags);
  }
  return kindFromAstKind(element.kind);
};

/** Child kinds Structurizr accepts directly under each scope. */
const ALLOWED_CHILD_KINDS: Partial<Record<string, ReadonlySet<string>>> = {
  model: new Set(["person", "softwareSystem", "element"]),
  softwareSystem: new Set(["container"]),
  container: new Set(["component"]),
};

const structurizrIncompatible = (
  message: string,
  element: string,
): ModelIssue => ({
  kind: "loader-warning",
  source: STRUCTURIZR_LOADER,
  code: "structurizr-incompatible",
  message,
  element,
});

/**
 * aact is lenient about where elements are declared — a software
 * system inside a software system still loads as a nested boundary —
 * but Structurizr rejects such a workspace, so say so: the file will
 * not open in Structurizr tooling.
 */
const reportStructurizrIncompatible = (
  element: Exclude<ElementNode, { kind: "group" }>,
  ctx: WalkContext,
  issues: ModelIssue[],
): void => {
  const name = element.assignedIdentifier?.name ?? element.name.value;
  const scope = ctx.parent?.kind ?? "model";
  const allowed = ALLOWED_CHILD_KINDS[scope];
  if (allowed && !allowed.has(element.kind)) {
    const where = ctx.parent
      ? `inside ${ctx.parent.kind} "${ctx.parent.name}"`
      : "at model level";
    issues.push(
      structurizrIncompatible(
        `${element.kind} "${name}" is declared ${where}. aact loads it, but Structurizr rejects this nesting, so the workspace will not open in Structurizr tools.`,
        name,
      ),
    );
  }
  if (element.kind === "component") return;
  for (const item of element.body) {
    if (item.kind === "group" && item.members.length === 0) {
      issues.push(
        structurizrIncompatible(
          `The group "${item.name.value}" statement in ${element.kind} "${name}" sets its group, but Structurizr accepts that form only inside a component. Wrap the element in a \`group "${item.name.value}" { ... }\` block instead.`,
          name,
        ),
      );
    }
  }
};

/**
 * Elements nested in a component, person or custom element have no
 * place in the C4 hierarchy (Structurizr rejects them). aact drops
 * them — and anything declared inside them — with an issue, and
 * remembers their identifiers so relationships to them are reported
 * as such instead of as undeclared.
 */
const dropNestedElements = (
  parent: Exclude<ElementNode, { kind: "group" }>,
  parentName: string,
  children: readonly (ElementNode | RelationshipNode)[],
  identifiers: IdentifierContext,
  issues: ModelIssue[],
): void => {
  for (const child of children) {
    for (const nested of flattenGroupTargets(child)) {
      dropNested(nested, parent.kind, parentName, identifiers, issues);
    }
  }
};

const dropNested = (
  nested: Exclude<ElementNode, { kind: "group" }>,
  parentKind: string,
  parentName: string,
  identifiers: IdentifierContext,
  issues: ModelIssue[],
): void => {
  const nestedName = nested.assignedIdentifier?.name ?? nested.name.value;
  const reason = `it is nested inside ${parentKind} "${parentName}", which cannot contain other elements`;
  issues.push({
    kind: "loader-warning",
    source: STRUCTURIZR_LOADER,
    code: "nested-element-dropped",
    message: `${nested.kind} "${nestedName}" was dropped: ${reason}. Structurizr rejects this too — declare it at the right level (components go inside a container).`,
    element: nestedName,
  });
  markDropped(nested, reason, identifiers);
};

const markDropped = (
  node: Exclude<ElementNode, { kind: "group" }>,
  reason: string,
  identifiers: IdentifierContext,
): void => {
  const id = node.assignedIdentifier?.name ?? node.name.value;
  identifiers.dropped.set(id.toLowerCase(), reason);
  for (const child of elementChildren(node)) {
    for (const nested of flattenGroupTargets(child)) {
      markDropped(nested, reason, identifiers);
    }
  }
};

const kindFromAstKind = (k: ElementNode["kind"]): ElementKind => {
  switch (k) {
    case "person": {
      return "Person";
    }
    case "softwareSystem": {
      return "System";
    }
    case "container": {
      return "Container";
    }
    case "component": {
      return "Component";
    }
    case "group": {
      // Groups have no Container counterpart and are handled before
      // leaf kind mapping. This fallback keeps the switch exhaustive.
      return "Container";
    }
    case "element": {
      // CustomElement is the escape hatch outside the five C4 kinds —
      // `Element` is an abstract C4 concept, not a kind. Surface it
      // as `Container` so the Model contract stays closed, then tags
      // (`["Element"]`) signal the special case to rules.
      return "Container";
    }
  }
};

/**
 * Push a Relation onto the source Container's `relations[]`. Source/dest
 * identifiers are resolved through `identifiers`. When the relationship
 * is in implicit-source form (`-> destination`) the source comes from
 * `enclosingElementName` — the element whose body contains the line.
 *
 * The `-/>` no-relationship form is parsed for grammar completeness
 * (deployment views use it) but does not produce a Model edge today.
 */
const handleRelationship = (
  rel: RelationshipNode,
  containers: Element[],
  identifiers: IdentifierContext,
  parserIssues: ModelIssue[],
  enclosingElementName?: string,
  referenceContextPath?: string,
): void => {
  if (rel.arrow === "-/>") return; // no-relationship form — deployment-only
  const sourceName = resolveRelationshipSource(
    rel,
    identifiers,
    enclosingElementName,
    referenceContextPath,
  );
  // `this` keyword on the destination side resolves to the enclosing
  // element — same rule as on the source side. `softwareSystem "X" {
  // container "Y" { other -> this } }` makes `Y` the destination.
  const destinationName = rel.destination.isThis
    ? enclosingElementName
    : resolveIdentifierRef(rel.destination, identifiers, referenceContextPath);
  if (!sourceName) {
    parserIssues.push({
      kind: "loader-warning",
      source: "structurizr",
      code: "relationship-source-not-resolved",
      message: withDroppedReason(
        `Relationship to "${rel.destination.name}" has no resolvable source in this scope and was ignored.`,
        rel.source?.name,
        identifiers,
      ),
      element: rel.destination.name,
    });
    return;
  }
  if (!destinationName) {
    parserIssues.push({
      kind: "loader-warning",
      source: "structurizr",
      code: "relationship-destination-not-resolved",
      message: withDroppedReason(
        `Relationship from "${sourceName}" references unknown destination "${rel.destination.name}" and was ignored.`,
        rel.destination.name,
        identifiers,
      ),
      element: sourceName,
    });
    return;
  }

  const idx = indexByName(containers, sourceName);
  if (idx === -1) {
    parserIssues.push({
      kind: "loader-warning",
      source: "structurizr",
      code: "relationship-source-not-represented",
      message: sourceNotRepresentedMessage(
        sourceName,
        destinationName,
        identifiers,
      ),
      element: sourceName,
    });
    return;
  }
  const droppedDestination = droppedReason(destinationName, identifiers);
  if (droppedDestination !== undefined) {
    parserIssues.push({
      kind: "loader-warning",
      source: "structurizr",
      code: "relationship-destination-not-represented",
      message: `Relationship from "${sourceName}" to "${destinationName}" was ignored: "${destinationName}" was dropped because ${droppedDestination}.`,
      element: sourceName,
    });
    return;
  }

  const body = aggregateRelationshipBody(rel.body);
  const relation: Relation = {
    to: destinationName,
    description: rel.headerDescription?.value,
    technology: rel.headerTechnology?.value,
    tags: dedupeTags([
      ...(rel.headerTags ? splitTags(rel.headerTags.value) : []),
      ...body.tags,
    ]),
    link: body.link,
    properties: body.properties,
    sourceLocation: rel.range,
  };

  // Container.relations is readonly in the public Model type, but the
  // collection arrays inside this builder are mutable. Replace the
  // entry in the containers list with a fresh object whose relations
  // include the new one. buildModel takes the final list once.
  const sourceContainer = containers[idx];
  containers[idx] = {
    ...sourceContainer,
    relations: [...sourceContainer.relations, relation],
  };
  if (rel.assignedIdentifier) {
    identifiers.relations.set(rel.assignedIdentifier.name.toLowerCase(), {
      from: sourceName,
      at: rel.range,
    });
  }
};

/**
 * Why `ref` names no element, when it names one aact dropped. A
 * hierarchical reference (`s.c.x`) is matched by its last segment; an
 * identifier that also names a live element is never "dropped".
 */
const droppedReason = (
  ref: string,
  identifiers: IdentifierContext,
): string | undefined => {
  const key = ref.toLowerCase();
  if (identifiers.map.has(key)) return undefined;
  return (
    identifiers.dropped.get(key) ??
    identifiers.dropped.get(key.slice(key.lastIndexOf(".") + 1))
  );
};

const withDroppedReason = (
  message: string,
  ref: string | undefined,
  identifiers: IdentifierContext,
): string => {
  const reason =
    ref === undefined ? undefined : droppedReason(ref, identifiers);
  return reason === undefined
    ? message
    : `${message} "${ref}" was dropped because ${reason}.`;
};

/**
 * Perspectives as properties: `perspective.<name>` (description),
 * `perspective.<name>.value` and, from the block form,
 * `perspective.<name>.url`. The reference always exposes
 * `Perspective.getValue()` as a string — `""` when omitted — so the
 * value property is always set and lookups never see undefined.
 */
const withPerspectives = (
  properties: Record<string, string> | undefined,
  entries: readonly PerspectiveEntry[],
): Record<string, string> => {
  const out = properties ?? {};
  for (const entry of entries) {
    const key = `perspective.${entry.name.name}`;
    out[key] = entry.description.value;
    out[`${key}.value`] = entry.value?.value ?? "";
    if (entry.url) out[`${key}.url`] = entry.url.value;
  }
  return out;
};

const sourceNotRepresentedMessage = (
  sourceName: string,
  destinationName: string,
  identifiers: IdentifierContext,
): string => {
  if ([...identifiers.map.values()].includes(sourceName)) {
    return boundaryRelationMessage(
      "source",
      sourceName,
      sourceName,
      destinationName,
    );
  }
  const dropped = droppedReason(sourceName, identifiers);
  if (dropped !== undefined) {
    return `Relationship from "${sourceName}" to "${destinationName}" was ignored: "${sourceName}" was dropped because ${dropped}.`;
  }
  return `Relationship from "${sourceName}" to "${destinationName}" was ignored: no element "${sourceName}" is declared before it. Declare the element first, or fix the identifier.`;
};

const aggregateRelationshipBody = (
  statements: readonly RelationshipBodyNode[],
): {
  tags: string[];
  link: string | undefined;
  properties: Record<string, string> | undefined;
} => {
  const tags: string[] = [];
  let link: string | undefined;
  let properties: Record<string, string> | undefined;

  for (const item of statements) {
    switch (item.kind) {
      case "tags":
      case "tag": {
        tags.push(...splitTags(item.value.value));
        break;
      }
      case "url": {
        link = item.value.value;
        break;
      }
      case "properties": {
        properties = properties ?? {};
        for (const entry of item.entries) {
          properties[entry.key.value] = entry.value.value;
        }
        break;
      }
      case "perspectives": {
        properties = withPerspectives(properties, item.entries);
        break;
      }
    }
  }

  return { tags: dedupeTags(tags), link, properties };
};

/**
 * Re-open form: `existing { body }`. Find the previously declared
 * element by identifier (possibly hierarchical: `bank.api`) and merge
 * its body statements into the existing Container or Boundary.
 * Relationships inside the reopen body get the resolved target as
 * their implicit source.
 */
const handleReopen = (
  reopen: ReopenNode,
  containers: Element[],
  boundaries: Boundary[],
  identifiers: IdentifierContext,
  parserIssues: ModelIssue[],
  ctx: WalkContext,
): void => {
  const state = { containers, boundaries, identifiers, issues: parserIssues };
  const target = resolveIdentifierRef(reopen.target, identifiers);
  if (target !== undefined && applyBody(target, reopen.body, state, ctx)) {
    return;
  }
  parserIssues.push({
    kind: "loader-warning",
    source: "structurizr",
    code: "reopen-target-not-found",
    message: `Reopen target "${reopen.target.name}" was not found; body was ignored.`,
    element: reopen.target.name,
  });
};

/** What the walk builds up. */
interface ModelState {
  readonly containers: Element[];
  readonly boundaries: Boundary[];
  readonly identifiers: IdentifierContext;
  readonly issues: ModelIssue[];
}

/**
 * Merge `body` into the element `name`: statements onto the element,
 * relationships with it as the implicit source, new elements under it.
 * False when there is no such element.
 */
const applyBody = (
  name: string,
  body: readonly ElementBodyNode[],
  state: ModelState,
  ctx: Pick<WalkContext, "groupSeparator" | "currentGroupPath">,
): boolean => {
  const { containers, boundaries, identifiers, issues } = state;
  const statements = body.filter(
    (b): b is AggregateBodyStatementNode =>
      b.kind !== "relationship" &&
      b.kind !== "selector" &&
      (!ELEMENT_KINDS.has(b.kind) || isGroupPropertyStatement(b)),
  );
  const newElements = body.filter((b): b is ElementNode =>
    isStructuralElementNode(b),
  );

  let leaf = indexByName(containers, name);
  if (leaf !== -1) {
    containers[leaf] = mergeContainerBody(containers[leaf], statements);
    if (newElements.length > 0) {
      promoteToBoundary(leaf, state);
      leaf = indexByName(containers, name);
    }
  }
  const boundary = indexByName(boundaries, name);
  if (leaf === -1 && boundary === -1) return false;

  if (boundary !== -1) {
    // A promoted leaf already has the statements; merging is idempotent.
    boundaries[boundary] = mergeBoundaryBody(boundaries[boundary], statements);
    const childCtx: WalkContext = {
      groupSeparator: ctx.groupSeparator,
      currentGroupPath: undefined,
      parent: { kind: "reopen", name },
      inheritedExternal: isInsideExternal(name, boundaries),
    };
    const elementNames: string[] = [];
    const boundaryNames: string[] = [];
    for (const child of newElements) {
      handleElement(
        child,
        containers,
        boundaries,
        identifiers,
        name,
        issues,
        childCtx,
      );
      for (const nested of declaredNames(child, name, identifiers)) {
        const nestedBoundary = indexByName(boundaries, nested) !== -1;
        (nestedBoundary ? boundaryNames : elementNames).push(nested);
      }
    }
    const target = boundaries[boundary];
    boundaries[boundary] = {
      ...target,
      elementNames: [...target.elementNames, ...elementNames],
      boundaryNames: [...target.boundaryNames, ...boundaryNames],
    };
  } else if (newElements.length > 0) {
    dropElementsUnder(name, containers[leaf].kind, newElements, state);
  }

  for (const rel of body) {
    if (rel.kind === "relationship") {
      handleRelationship(rel, containers, identifiers, issues, name, name);
    }
  }
  setGroup(name, ctx.currentGroupPath, state);
  handleSelectorsIn(body, state, name, ctx.groupSeparator);
  return true;
};

const PROMOTABLE: Partial<Record<ElementKind, Boundary["kind"]>> = {
  System: "System",
  Container: "Container",
  ContainerDb: "Container",
  ContainerQueue: "Container",
};

/**
 * A software system or container that gets its first child becomes a
 * boundary, as if it had been declared with children. Boundaries have
 * no relations, so those it already had are reported.
 */
const promoteToBoundary = (index: number, state: ModelState): void => {
  const { containers, boundaries, identifiers, issues } = state;
  const leaf = containers[index];
  const kind = PROMOTABLE[leaf.kind];
  if (kind === undefined || identifiers.custom.has(leaf.name)) return;
  containers.splice(index, 1);
  nameIndexes.delete(containers);
  for (const [i, parent] of boundaries.entries()) {
    if (!parent.elementNames.includes(leaf.name)) continue;
    boundaries[i] = {
      ...parent,
      elementNames: parent.elementNames.filter((n) => n !== leaf.name),
      boundaryNames: [...parent.boundaryNames, leaf.name],
    };
  }
  boundaries.push({
    name: leaf.name,
    label: leaf.label,
    kind,
    description: leaf.description || undefined,
    tags: leaf.tags,
    elementNames: [],
    boundaryNames: [],
    link: leaf.link,
    properties: leaf.properties,
    sourceLocation: leaf.sourceLocation,
  });
  for (const relation of leaf.relations) {
    issues.push({
      kind: "loader-warning",
      source: STRUCTURIZR_LOADER,
      code: "relationship-source-not-represented",
      message: boundaryRelationMessage(
        "source",
        leaf.name,
        leaf.name,
        relation.to,
      ),
      element: leaf.name,
    });
  }
};

/** True when the boundary, or one around it, is tagged external. */
const isInsideExternal = (
  name: string,
  boundaries: readonly Boundary[],
): boolean => {
  let current = boundaries.find((b) => b.name === name);
  while (current) {
    if (hasExternalTag(current.tags)) return true;
    const inner = current.name;
    current = boundaries.find((b) => b.boundaryNames.includes(inner));
  }
  return false;
};

const dropElementsUnder = (
  name: string,
  kind: ElementKind,
  children: readonly ElementNode[],
  { identifiers, issues }: ModelState,
): void => {
  for (const nested of children.flatMap((c) => flattenGroupTargets(c))) {
    dropNested(nested, kind.toLowerCase(), name, identifiers, issues);
  }
};

const setGroup = (
  name: string,
  group: string | undefined,
  { containers, boundaries }: ModelState,
): void => {
  if (group === undefined) return;
  const leaf = indexByName(containers, name);
  if (leaf !== -1) {
    const properties = { ...containers[leaf].properties, group };
    containers[leaf] = { ...containers[leaf], properties };
    return;
  }
  const boundary = indexByName(boundaries, name);
  const properties = { ...boundaries[boundary].properties, group };
  boundaries[boundary] = { ...boundaries[boundary], properties };
};

const handleSelectorsIn = (
  body: readonly ElementBodyNode[],
  state: ModelState,
  path: string,
  groupSeparator: string | undefined,
): void => {
  for (const node of body) {
    if (node.kind !== "selector") continue;
    handleSelector(node, state, path, { groupSeparator, ...MODEL_SCOPE });
  }
};

const SELECTOR_KEYWORD: Readonly<Record<SelectorNode["selector"], string>> = {
  element: "!element",
  elements: "!elements",
  relationship: "!relationship",
  relationships: "!relationships",
};

const handleSelector = (
  node: SelectorNode,
  state: ModelState,
  path: string | undefined,
  ctx: WalkContext,
): void => {
  const { containers, boundaries, identifiers, issues } = state;
  const { expression } = node;
  const reject = (why: string): void => {
    issues.push({
      kind: "loader-warning",
      source: STRUCTURIZR_LOADER,
      code: "selector-not-applied",
      message: `${SELECTOR_KEYWORD[node.selector]} ${expression} was not applied: ${why}.`,
    });
  };
  const elements = selectables(containers, boundaries, identifiers.custom);
  const relations = containers.flatMap((c) =>
    c.relations.map((relation) => ({ from: c.name, relation })),
  );
  const resolve = (ref: string): string | undefined => {
    const name = resolveIdentifierRef({ name: ref }, identifiers, path);
    return elements.some((e) => e.name === name) ? name : undefined;
  };

  if (node.selector === "element") {
    const name = expression.includes("://")
      ? byCanonicalName(expression, elements)?.name
      : resolve(expression);
    if (name === undefined || !applyBody(name, node.body, state, ctx)) {
      reject(
        "no such element is declared before it (aact does not model deployment nodes)",
      );
      return;
    }
    if (node.assignedIdentifier) {
      const alias = node.assignedIdentifier.name.toLowerCase();
      identifiers.map.set(alias, name);
    }
    return;
  }

  const byId = (ref: string): SelectableRelation[] => {
    const key = identifiers.relations.get(ref.toLowerCase());
    return key
      ? relations.filter(
          (r) => r.from === key.from && r.relation.sourceLocation === key.at,
        )
      : [];
  };
  if (node.selector === "relationship") {
    const found = expression.includes("://")
      ? relationsByCanonicalName(expression, elements, relations)
      : byId(expression);
    if (found.length === 0) {
      reject("no such relationship is declared before it");
      return;
    }
    mergeIntoRelations(new Set(found), node.body, state);
    return;
  }

  try {
    const selection = select(expression, {
      elements,
      relations,
      resolve,
      group: (ref) => identifiers.groups.get(ref.toLowerCase()),
      relation: byId,
    });
    if (node.selector === "relationships") {
      if (selection.relations.size === 0) reject("it selects no relationships");
      mergeIntoRelations(selection.relations, node.body, state);
      return;
    }
    if (selection.elements.size === 0) reject("it selects no elements");
    // Children belong to one parent, so they cannot be declared here.
    const body = node.body.filter((b) => !isStructuralElementNode(b));
    if (body.length < node.body.length) {
      reject("elements cannot be declared inside it; the rest of the body was");
    }
    for (const element of selection.elements) {
      applyBody(element.name, body, state, ctx);
    }
  } catch (error) {
    if (!(error instanceof SelectorError)) throw error;
    reject(error.message);
  }
};

const mergeIntoRelations = (
  selected: ReadonlySet<SelectableRelation>,
  body: readonly ElementBodyNode[],
  { containers }: ModelState,
): void => {
  const delta = aggregateRelationshipBody(
    body.filter(
      (b): b is RelationshipBodyNode =>
        b.kind === "tags" ||
        b.kind === "tag" ||
        b.kind === "url" ||
        b.kind === "properties" ||
        b.kind === "perspectives",
    ),
  );
  const chosen = new Set([...selected].map((s) => s.relation));
  for (const from of new Set([...selected].map((s) => s.from))) {
    const index = indexByName(containers, from);
    const source = containers[index];
    containers[index] = {
      ...source,
      relations: source.relations.map((r) =>
        chosen.has(r)
          ? {
              ...r,
              tags: dedupeTags([...r.tags, ...delta.tags]),
              link: delta.link ?? r.link,
              properties: mergeProperties(r.properties, delta.properties),
            }
          : r,
      ),
    };
  }
};

/**
 * Apply body-statement deltas (description / technology / tags / url /
 * properties) to an existing Container. Used by the reopen path.
 */
const mergeContainerBody = (
  c: Element,
  statements: readonly AggregateBodyStatementNode[],
): Element => {
  const delta = aggregateBodyStatements(statements);
  const technology = delta.technology ?? c.technology;
  const tags = dedupeTags([...c.tags, ...delta.tags]);
  return {
    ...c,
    description: delta.description ?? c.description,
    kind: inferKindForExistingContainer(c, technology, tags),
    external: c.external || hasExternalTag(tags),
    technology,
    tags,
    link: delta.link ?? c.link,
    properties: mergeProperties(c.properties, delta.properties),
  };
};

const inferKindForExistingContainer = (
  c: Element,
  technology: string | undefined,
  tags: readonly string[],
): ElementKind => {
  if (
    c.kind === "Container" ||
    c.kind === "ContainerDb" ||
    c.kind === "ContainerQueue"
  ) {
    return inferKindFromTechnology(technology, c.label, tags);
  }
  if (
    c.kind === "Component" ||
    c.kind === "ComponentDb" ||
    c.kind === "ComponentQueue"
  ) {
    return inferComponentKind(technology, c.label, tags);
  }
  return c.kind;
};

const mergeBoundaryBody = (
  b: Boundary,
  statements: readonly AggregateBodyStatementNode[],
): Boundary => {
  const delta = aggregateBodyStatements(statements);
  return {
    ...b,
    description: delta.description ?? b.description,
    tags: dedupeTags([...b.tags, ...delta.tags]),
    link: delta.link ?? b.link,
    properties: mergeProperties(b.properties, delta.properties),
  };
};

const mergeProperties = (
  base: Readonly<Record<string, string>> | undefined,
  delta: Record<string, string> | undefined,
): Record<string, string> | undefined => {
  if (!base && !delta) return undefined;
  return { ...base, ...delta };
};

const dedupeTags = (tags: readonly string[]): string[] => {
  const seen = new Set<string>();
  return tags.filter((t) => (seen.has(t) ? false : (seen.add(t), true)));
};

/**
 * Aggregate a list of body statements into a normalised delta.
 * Mirrors the relevant cases from aggregateBody but without an
 * element header to seed defaults from.
 */
const aggregateBodyStatements = (
  statements: readonly AggregateBodyStatementNode[],
): {
  description: string | undefined;
  technology: string | undefined;
  tags: string[];
  link: string | undefined;
  properties: Record<string, string> | undefined;
} => {
  let description: string | undefined;
  let technology: string | undefined;
  const tags: string[] = [];
  let link: string | undefined;
  let properties: Record<string, string> | undefined;

  for (const item of statements) {
    switch (item.kind) {
      case "description": {
        description = item.value.value;
        break;
      }
      case "technology": {
        technology = item.value.value;
        break;
      }
      case "tags": {
        tags.push(...splitTags(item.value.value));
        break;
      }
      case "tag": {
        // `tag` is an alias for `tags` in the reference; same split.
        tags.push(...splitTags(item.value.value));
        break;
      }
      case "url": {
        link = item.value.value;
        break;
      }
      case "properties": {
        properties = properties ?? {};
        for (const entry of item.entries) {
          properties[entry.key.value] = entry.value.value;
        }
        break;
      }
      case "perspectives": {
        properties = withPerspectives(properties, item.entries);
        break;
      }
      case "group": {
        if (item.members.length === 0) {
          properties = properties ?? {};
          properties.group = item.name.value;
        }
        break;
      }
      // No default
    }
  }
  return { description, technology, tags, link, properties };
};

/**
 * Resolve a relationship's source identifier to the target Container's
 * name. Three cases:
 *   - explicit source (`a -> b`) → look up `a` in the identifier map
 *   - `this -> b` → enclosing element
 *   - implicit source (`-> b`) → enclosing element
 */
const resolveRelationshipSource = (
  rel: RelationshipNode,
  identifiers: IdentifierContext,
  enclosingElementName: string | undefined,
  referenceContextPath: string | undefined,
): string | undefined => {
  if (!rel.source) return enclosingElementName;
  if (rel.source.isThis) return enclosingElementName;
  return resolveIdentifierRef(rel.source, identifiers, referenceContextPath);
};

const resolveIdentifierRef = (
  ref: { readonly name: string },
  identifiers: IdentifierContext,
  referenceContextPath?: string,
): string | undefined => {
  const raw = ref.name.toLowerCase();
  if (identifiers.scope === "hierarchical" && referenceContextPath) {
    // The enclosing element first, then each of its parents, so inside
    // system `s` both `api` and `api.handler` find `s.api…`.
    let scope = referenceContextPath.toLowerCase();
    while (scope.length > 0) {
      const scoped = identifiers.map.get(`${scope}.${raw}`);
      if (scoped) return scoped;
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf(".")));
    }
  }
  const direct = identifiers.map.get(raw);
  if (direct) return direct;
  return identifiers.scope === "flat" ? ref.name : undefined;
};

const splitTags = (raw: string): readonly string[] =>
  raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
