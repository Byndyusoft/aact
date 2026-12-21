import type { Edge, Node } from "@xyflow/svelte";

import type {
  Boundary,
  BoundaryKind,
  Element,
  Model,
  Relation,
  SourceLocation,
} from "./types.ts";
// Extensionless so the root test suite (no allowImportingTsExtensions)
// can import this module directly.
import { runElkLayout } from "./layoutWorkerClient";

/**
 * Three layout strategies sharing one ELK pipeline:
 *
 *   - `layoutScope`  — Drill mode. Flat layout for the current
 *                      breadcrumb level; siblings only, parents are
 *                      replaced as the user descends.
 *
 *   - `layoutNested` — Expand-in-place mode. Boundaries the user
 *                      toggles open render inline as containers,
 *                      with their children visible alongside parent
 *                      siblings.
 *
 *   - `layoutFlat`   — Full hierarchy. Every boundary in the model
 *                      starts expanded; user sees the whole tree at
 *                      once. Useful for an overview or print.
 *
 * Every mode resolves relations the same way: each relation attaches
 * to the deepest visible node (the element itself, or its collapsed
 * boundary), relations that end inside one node are hidden, and the
 * rest are grouped by (source, target) with direction kept. One
 * relation keeps its own label; several become "N relationships"
 * with the union of their technologies. The underlying relations
 * travel with the edge so the inspector can list them.
 *
 * ELK routes the edges and places their labels; the route comes back
 * in root coordinates (`elk.json.edgeCoords: ROOT`) and is drawn by
 * `C4Edge.svelte` as one path with rounded bends.
 *
 * The id-prefix convention (`b:` for boundaries, `e:` for elements)
 * is exported so node components and click handlers can decode IDs.
 */
export const NODE_WIDTH = 224;
export const NODE_HEIGHT = 112;
export const PERSON_HEIGHT = 136;
const BOUNDARY_PADDING = "[top=56, left=32, bottom=32, right=32]";

export const elementId = (name: string): string => `e:${name}`;
export const boundaryId = (name: string): string => `b:${name}`;

export type Identity =
  | "person"
  | "system"
  | "container"
  | "component"
  | "external";
export type Shape = "box" | "person" | "db" | "queue";

export const elementIdentity = (
  e: Pick<Element, "kind" | "external">,
): Identity => {
  if (e.kind === "Person") return e.external ? "external" : "person";
  if (e.external) return "external";
  if (e.kind.startsWith("System")) return "system";
  if (e.kind.startsWith("Container")) return "container";
  return "component";
};

export const elementShape = (kind: Element["kind"]): Shape => {
  if (kind === "Person") return "person";
  if (kind.endsWith("Db")) return "db";
  if (kind.endsWith("Queue")) return "queue";
  return "box";
};

const KIND_NAME: Readonly<Record<string, string>> = {
  Person: "Person",
  System: "Software System",
  Container: "Container",
  Component: "Component",
  Enterprise: "Enterprise",
};

const baseKind = (kind: string): string => kind.replace(/(Db|Queue)$/, "");

/** C4 type line: `Container: PostgreSQL`, `Software System, external`. */
export const elementTypeLine = (
  e: Pick<Element, "kind" | "external" | "technology">,
): string => {
  const base = KIND_NAME[baseKind(e.kind)] ?? e.kind;
  const tech = e.technology ? `: ${e.technology}` : "";
  return `${base}${tech}${e.external ? ", external" : ""}`;
};

/** A type line with the technology dropped: `Container, external`. */
export const withoutTechnology = (typeLine: string): string =>
  typeLine.replace(/: [^,]*/, "");

export const boundaryTypeLine = (kind: BoundaryKind): string =>
  KIND_NAME[kind] ?? kind;

const CHILD_NOUN: Readonly<Record<BoundaryKind, [string, string]>> = {
  Enterprise: ["system", "systems"],
  System: ["container", "containers"],
  Container: ["component", "components"],
  Component: ["element", "elements"],
};

export const childCountLabel = (kind: BoundaryKind, count: number): string => {
  const [one, many] = CHILD_NOUN[kind] ?? ["element", "elements"];
  return `${count} ${count === 1 ? one : many}`;
};

const elementNodeType = (kind: Element["kind"]): string => {
  const shape = elementShape(kind);
  if (shape === "person") return "person";
  if (shape === "db") return "database";
  if (shape === "queue") return "queue";
  return "element";
};

const leafSize = (kind: Element["kind"]): { width: number; height: number } =>
  kind === "Person"
    ? { width: NODE_WIDTH, height: PERSON_HEIGHT }
    : { width: NODE_WIDTH, height: NODE_HEIGHT };

const elementNodeData = (e: Element): Record<string, unknown> => ({
  name: e.name,
  label: e.label,
  kind: e.kind,
  description: e.description ?? "",
  external: e.external,
  technology: e.technology ?? "",
  tags: e.tags,
  identity: elementIdentity(e),
  shape: elementShape(e.kind),
  typeLine: elementTypeLine(e),
});

const boundaryNodeData = (
  b: Boundary,
  options: { expanded: boolean; canExpand: boolean },
): Record<string, unknown> => {
  const childCount = b.elementNames.length + b.boundaryNames.length;
  return {
    name: b.name,
    label: b.label,
    kind: b.kind,
    description: b.description ?? "",
    childCount,
    childLabel: childCountLabel(b.kind, childCount),
    typeLine: boundaryTypeLine(b.kind),
    expanded: options.expanded,
    canExpand: options.canExpand,
  };
};

/** One model relation as it travels with a drawn edge. */
export interface RelationRef {
  readonly from: string;
  readonly to: string;
  readonly description?: string;
  readonly technology?: string;
  readonly sourceLocation?: SourceLocation;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Payload of every edge `C4Edge.svelte` draws. */
export interface EdgeData extends Record<string, unknown> {
  readonly relations: readonly RelationRef[];
  readonly crossBoundary: boolean;
  /** Label lines: the description (or "N relationships"), then `[tech]`. */
  readonly lines: readonly string[];
  /** ELK route in flow coordinates; null until laid out. */
  readonly points: readonly Point[] | null;
  /** ELK label box (top-left + size) in flow coordinates. */
  readonly labelBox: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  } | null;
}

export const edgeLines = (relations: readonly RelationRef[]): string[] => {
  if (relations.length === 1) {
    const r = relations[0]!;
    const out: string[] = [];
    if (r.description) out.push(r.description);
    if (r.technology) out.push(`[${r.technology}]`);
    return out;
  }
  const techs = [
    ...new Set(relations.map((r) => r.technology).filter(Boolean)),
  ] as string[];
  const out = [`${relations.length} relationships`];
  if (techs.length) out.push(`[${techs.join(", ")}]`);
  return out;
};

const LABEL_MAX = 180;
/** Rough text metrics for ELK's label reservation (13px UI font). */
export const labelSize = (
  lines: readonly string[],
): { width: number; height: number } => {
  if (!lines.length) return { width: 0, height: 0 };
  const widths = lines.map((line, i) => line.length * (i === 0 ? 7 : 6.4) + 12);
  return {
    width: Math.min(LABEL_MAX, Math.ceil(Math.max(...widths))),
    height: lines.length === 1 ? 18 : 34,
  };
};

export interface LayoutScope {
  readonly elements: readonly Element[];
  readonly boundaries: readonly Boundary[];
  readonly relations: readonly ScopeRelation[];
}

export interface ScopeRelation {
  readonly from: string;
  readonly to: string;
  readonly fromKind: "element" | "boundary";
  readonly toKind: "element" | "boundary";
  readonly relations: readonly RelationRef[];
  readonly crossBoundary: boolean;
}

export interface LayoutResult {
  readonly nodes: Node[];
  readonly edges: Edge[];
}

const layeredOptions: Record<string, string> = {
  "elk.algorithm": "layered",
  "elk.direction": "RIGHT",
  "elk.edgeRouting": "ORTHOGONAL",
  "elk.layered.spacing.nodeNodeBetweenLayers": "56",
  "elk.spacing.nodeNode": "56",
  "elk.spacing.edgeEdge": "16",
  "elk.spacing.edgeNode": "24",
  "elk.spacing.edgeLabel": "4",
  "elk.layered.spacing.edgeEdgeBetweenLayers": "16",
  "elk.layered.spacing.edgeNodeBetweenLayers": "24",
  "elk.padding": "[top=32, left=32, bottom=32, right=32]",
  "elk.json.edgeCoords": "ROOT",
};

const containerLayoutOptions: Record<string, string> = {
  "elk.padding": BOUNDARY_PADDING,
};

/** ----------------------------------------------------------------
 *  Relation resolution shared by every mode.
 *  ---------------------------------------------------------------- */

type Owner = { kind: "element" | "boundary"; name: string };

const kindOf = (model: Model, name: string): Owner["kind"] | undefined => {
  if (model.elements[name]) return "element";
  return model.boundaries[name] ? "boundary" : undefined;
};

const buildParentMap = (model: Model): Map<string, string> => {
  const parent = new Map<string, string>();
  for (const b of Object.values(model.boundaries)) {
    for (const child of b.boundaryNames) parent.set(child, b.name);
    for (const el of b.elementNames) parent.set(el, b.name);
  }
  return parent;
};

export interface SourcedRelation {
  readonly from: string;
  readonly relation: Relation;
}

/** Every relation, those written on a system or container with nested
 *  elements included. */
export const allRelations = (model: Model): SourcedRelation[] =>
  [
    ...Object.values(model.elements),
    ...Object.values(model.boundaries),
  ].flatMap((n) =>
    (n.relations ?? []).map((relation) => ({ from: n.name, relation })),
  );

/**
 * Relations to draw. One written on both levels (`shop -> crm` and
 * `shop.api -> crm.web`) is the same dependency: only the lower one is
 * kept, and it is lifted to the visible nodes like any other.
 */
const distinctRelations = (
  model: Model,
  parentMap: ReadonlyMap<string, string>,
): SourcedRelation[] => {
  const relations = allRelations(model);
  const key = (from: string, to: string): string => JSON.stringify([from, to]);
  const upwards = (name: string): string[] => {
    const chain: string[] = [];
    let n: string | undefined = name;
    while (n !== undefined && !chain.includes(n)) {
      chain.push(n);
      n = parentMap.get(n);
    }
    return chain;
  };
  const detailed = new Set<string>();
  for (const { from, relation } of relations) {
    const targets = upwards(relation.to);
    for (const [i, source] of upwards(from).entries()) {
      for (const [j, target] of targets.entries()) {
        if (i + j > 0) detailed.add(key(source, target));
      }
    }
  }
  return relations.filter((r) => !detailed.has(key(r.from, r.relation.to)));
};

/**
 * "Cross-boundary" is a property of the original relation, not of
 * its visible-endpoint resolution: both elements share a non-null
 * immediate parent → intra, everything else → cross. The flag lets
 * the "cross-boundary only" filter quieten intra edges without
 * re-running ELK.
 */
const isCrossBoundary = (
  fromName: string,
  toName: string,
  parentMap: ReadonlyMap<string, string>,
): boolean => {
  const fp = parentMap.get(fromName) ?? null;
  const tp = parentMap.get(toName) ?? null;
  return fp === null || tp === null || fp !== tp;
};

const resolveRelations = (
  model: Model,
  ownerOf: (name: string) => Owner | undefined,
): ScopeRelation[] => {
  const parentMap = buildParentMap(model);
  const out = new Map<string, ScopeRelation>();
  for (const { from: source, relation: rel } of distinctRelations(
    model,
    parentMap,
  )) {
    const from = ownerOf(source);
    const to = ownerOf(rel.to);
    if (!from || !to) continue;
    const fromKey = `${from.kind}:${from.name}`;
    const toKey = `${to.kind}:${to.name}`;
    if (fromKey === toKey) continue;
    const ref: RelationRef = {
      from: source,
      to: rel.to,
      description: rel.description,
      technology: rel.technology,
      sourceLocation: rel.sourceLocation,
    };
    const cross = isCrossBoundary(source, rel.to, parentMap);
    const key = `${fromKey}->${toKey}`;
    const existing = out.get(key);
    out.set(
      key,
      existing
        ? {
            ...existing,
            relations: [...existing.relations, ref],
            crossBoundary: existing.crossBoundary || cross,
          }
        : {
            from: from.name,
            to: to.name,
            fromKind: from.kind,
            toKind: to.kind,
            relations: [ref],
            crossBoundary: cross,
          },
    );
  }
  return [...out.values()];
};

const collectStandaloneAndRoots = (
  model: Model,
): { rootBoundaries: Boundary[]; standalone: Element[] } => {
  const rootBoundaries = (model.rootBoundaryNames ?? [])
    .map((n) => model.boundaries[n])
    .filter((b): b is Boundary => Boolean(b));
  const bounded = new Set<string>();
  const walk = (b: Boundary): void => {
    for (const n of b.elementNames) bounded.add(n);
    for (const child of b.boundaryNames) {
      const cb = model.boundaries[child];
      if (cb) walk(cb);
    }
  };
  for (const b of rootBoundaries) walk(b);
  const standalone = Object.values(model.elements).filter(
    (e) => !bounded.has(e.name),
  );
  return { rootBoundaries, standalone };
};

/** Owner lookup for Drill mode: visible elements own themselves,
 *  a visible boundary owns itself and everything inside it. */
const drillOwnership = (
  model: Model,
  visibleBoundaries: readonly Boundary[],
  visibleElements: readonly Element[],
): Map<string, Owner> => {
  const owner = new Map<string, Owner>();
  for (const e of visibleElements)
    owner.set(e.name, { kind: "element", name: e.name });
  const walk = (b: Boundary, top: Boundary): void => {
    if (!owner.has(b.name)) {
      owner.set(b.name, { kind: "boundary", name: top.name });
    }
    for (const n of b.elementNames) {
      if (!owner.has(n)) owner.set(n, { kind: "boundary", name: top.name });
    }
    for (const child of b.boundaryNames) {
      const cb = model.boundaries[child];
      if (cb) walk(cb, top);
    }
  };
  for (const b of visibleBoundaries) walk(b, b);
  return owner;
};

export const sliceModel = (
  model: Model,
  breadcrumb: readonly {
    readonly kind: "landscape" | "boundary";
    readonly name?: string;
  }[],
): LayoutScope => {
  const top = breadcrumb[breadcrumb.length - 1] ?? { kind: "landscape" };

  let boundaries: Boundary[];
  let elements: Element[];
  if (top.kind === "landscape") {
    const roots = collectStandaloneAndRoots(model);
    boundaries = roots.rootBoundaries;
    elements = roots.standalone;
  } else {
    const b = top.name ? model.boundaries[top.name] : undefined;
    if (!b) return { boundaries: [], elements: [], relations: [] };
    elements = b.elementNames
      .map((n) => model.elements[n])
      .filter((e): e is Element => Boolean(e));
    boundaries = b.boundaryNames
      .map((n) => model.boundaries[n])
      .filter((nb): nb is Boundary => Boolean(nb));
  }
  const owner = drillOwnership(model, boundaries, elements);
  return {
    boundaries,
    elements,
    relations: resolveRelations(model, (n) => owner.get(n)),
  };
};

/**
 * Resolve a relation endpoint to the deepest visible node. Walks up
 * the parent chain; if a parent isn't expanded, the collapsed parent
 * becomes the visible endpoint instead.
 */
const visibleEndpoint = (
  name: string,
  startKind: Owner["kind"],
  expanded: ReadonlySet<string>,
  parentMap: ReadonlyMap<string, string>,
): Owner => {
  let current = name;
  let kind = startKind;
  for (;;) {
    const parent = parentMap.get(current);
    if (parent === undefined || expanded.has(parent)) {
      return { kind, name: current };
    }
    current = parent;
    kind = "boundary";
  }
};

/** ----------------------------------------------------------------
 *  ELK round-trip.
 *  ---------------------------------------------------------------- */

interface ElkInputNode {
  id: string;
  width?: number;
  height?: number;
  children?: ElkInputNode[];
  layoutOptions?: Record<string, string>;
}

interface ElkInputEdge {
  id: string;
  sources: string[];
  targets: string[];
  labels?: { text: string; width: number; height: number }[];
}

interface ElkResultNode {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  children?: readonly ElkResultNode[];
  edges?: readonly ElkResultEdge[];
}

interface ElkResultEdge {
  id: string;
  sections?: readonly {
    startPoint: Point;
    endPoint: Point;
    bendPoints?: readonly Point[];
  }[];
  labels?: readonly {
    x?: number;
    y?: number;
    width?: number;
    height?: number;
  }[];
}

const endpointId = (kind: Owner["kind"], name: string): string =>
  kind === "boundary" ? boundaryId(name) : elementId(name);

const toElkEdges = (relations: readonly ScopeRelation[]): ElkInputEdge[] =>
  relations.map((r) => {
    const source = endpointId(r.fromKind, r.from);
    const target = endpointId(r.toKind, r.to);
    const lines = edgeLines(r.relations);
    const size = labelSize(lines);
    return {
      id: `${source}->${target}`,
      sources: [source],
      targets: [target],
      ...(lines.length
        ? { labels: [{ text: lines.join("\n"), ...size }] }
        : {}),
    };
  });

/** ELK lists hierarchy-crossing edges on the root graph or on a
 *  compound node; collect them from every level by id. */
const collectEdgeResults = (
  root: ElkResultNode,
  out = new Map<string, ElkResultEdge>(),
): Map<string, ElkResultEdge> => {
  for (const e of root.edges ?? []) out.set(e.id, e);
  for (const c of root.children ?? []) collectEdgeResults(c, out);
  return out;
};

const toFlowEdges = (
  relations: readonly ScopeRelation[],
  laid: ReadonlyMap<string, ElkResultEdge>,
): Edge[] =>
  relations.map((r) => {
    const source = endpointId(r.fromKind, r.from);
    const target = endpointId(r.toKind, r.to);
    const id = `${source}->${target}`;
    const result = laid.get(id);
    const section = result?.sections?.[0];
    const label = result?.labels?.[0];
    const data: EdgeData = {
      relations: r.relations,
      crossBoundary: r.crossBoundary,
      lines: edgeLines(r.relations),
      points: section
        ? [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]
        : null,
      labelBox:
        label && label.x !== undefined && label.y !== undefined
          ? {
              x: label.x,
              y: label.y,
              width: label.width ?? 0,
              height: label.height ?? 0,
            }
          : null,
    };
    return { id, source, target, type: "c4", data };
  });

/**
 * Nodes carry their ELK size as fixed dimensions. Without them xyflow
 * re-measures (and hides) every node whenever the decorated node
 * array is rebuilt — on each selection — which swallows the second
 * click of a double-click.
 */
const fixedSize = (
  width: number,
  height: number,
): Pick<Node, "width" | "height" | "style"> => ({
  width,
  height,
  style: `width: ${width}px; height: ${height}px;`,
});

/** ----------------------------------------------------------------
 *  Drill mode. One scope, flat layout.
 *  ---------------------------------------------------------------- */

export const layoutScope = async (
  scope: LayoutScope,
  aspect?: number,
): Promise<LayoutResult> => {
  if (aspect === undefined) return layoutScopeIn(scope, "RIGHT");
  const candidates = await Promise.all([
    layoutScopeIn(scope, "RIGHT"),
    layoutScopeIn(scope, "DOWN"),
  ]);
  return pickByAspect(candidates, aspect);
};

const layoutScopeIn = async (
  scope: LayoutScope,
  direction: "RIGHT" | "DOWN",
): Promise<LayoutResult> => {
  const children: ElkInputNode[] = [
    ...scope.boundaries.map((b) => ({
      id: boundaryId(b.name),
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
    })),
    ...scope.elements.map((e) => ({
      id: elementId(e.name),
      ...leafSize(e.kind),
    })),
  ];
  const result = await runElkLayout<ElkResultNode>({
    id: "root",
    layoutOptions: { ...layeredOptions, "elk.direction": direction },
    children,
    edges: toElkEdges(scope.relations),
  });
  const placed = new Map((result.children ?? []).map((c) => [c.id, c]));

  const nodes: Node[] = [];
  for (const b of scope.boundaries) {
    const id = boundaryId(b.name);
    const laid = placed.get(id);
    nodes.push({
      id,
      type: "boundary",
      position: { x: laid?.x ?? 0, y: laid?.y ?? 0 },
      data: boundaryNodeData(b, { expanded: false, canExpand: false }),
      ...fixedSize(NODE_WIDTH, NODE_HEIGHT),
    });
  }
  for (const e of scope.elements) {
    const id = elementId(e.name);
    const laid = placed.get(id);
    const { width, height } = leafSize(e.kind);
    nodes.push({
      id,
      type: elementNodeType(e.kind),
      position: { x: laid?.x ?? 0, y: laid?.y ?? 0 },
      data: elementNodeData(e),
      ...fixedSize(width, height),
    });
  }
  return {
    nodes,
    edges: toFlowEdges(scope.relations, collectEdgeResults(result)),
  };
};

/** ----------------------------------------------------------------
 *  Nested / Flat modes — hierarchical layout with `parentId`.
 *  ---------------------------------------------------------------- */

const buildNestedTree = (
  model: Model,
  expanded: ReadonlySet<string>,
  rootBoundaries: readonly Boundary[],
  standalone: readonly Element[],
  edges: readonly ElkInputEdge[],
): ElkInputNode & {
  layoutOptions: Record<string, string>;
  edges: ElkInputEdge[];
} => {
  const renderBoundary = (b: Boundary): ElkInputNode => {
    if (!expanded.has(b.name)) {
      return { id: boundaryId(b.name), width: NODE_WIDTH, height: NODE_HEIGHT };
    }
    const children: ElkInputNode[] = [];
    for (const childName of b.boundaryNames) {
      const child = model.boundaries[childName];
      if (child) children.push(renderBoundary(child));
    }
    for (const childName of b.elementNames) {
      const child = model.elements[childName];
      if (child)
        children.push({ id: elementId(child.name), ...leafSize(child.kind) });
    }
    return {
      id: boundaryId(b.name),
      children,
      layoutOptions: containerLayoutOptions,
    };
  };

  return {
    id: "root",
    layoutOptions: {
      ...layeredOptions,
      // INCLUDE_CHILDREN lets edges cross hierarchy levels — without
      // it `layered` errors on edges that span containers.
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
    },
    children: [
      ...rootBoundaries.map(renderBoundary),
      ...standalone.map((e) => ({
        id: elementId(e.name),
        ...leafSize(e.kind),
      })),
    ],
    edges: [...edges],
  };
};

/**
 * Flatten ELK's nested result into Svelte Flow nodes. ELK returns
 * child positions relative to their parent — exactly what
 * `parentId` + `extent: "parent"` expects.
 */
const flattenElkResult = (
  results: readonly ElkResultNode[],
  model: Model,
  expanded: ReadonlySet<string>,
  parentId: string | undefined,
  canExpand = true,
): Node[] => {
  const out: Node[] = [];
  for (const r of results) {
    const position = { x: r.x ?? 0, y: r.y ?? 0 };
    const name = r.id.slice(2);
    let node: Node | null = null;
    if (r.id.startsWith("b:")) {
      const b = model.boundaries[name];
      if (!b) continue;
      const isExpanded = expanded.has(name);
      node = {
        id: r.id,
        type: "boundary",
        position,
        data: boundaryNodeData(b, { expanded: isExpanded, canExpand }),
        ...fixedSize(r.width ?? NODE_WIDTH, r.height ?? NODE_HEIGHT),
      };
      if (parentId) {
        node.parentId = parentId;
        node.extent = "parent";
      }
      out.push(node);
      if (isExpanded && r.children?.length) {
        out.push(
          ...flattenElkResult(r.children, model, expanded, r.id, canExpand),
        );
      }
      continue;
    }
    const el = model.elements[name];
    if (!el) continue;
    const size = leafSize(el.kind);
    node = {
      id: r.id,
      type: elementNodeType(el.kind),
      position,
      data: elementNodeData(el),
      ...fixedSize(r.width || size.width, r.height || size.height),
    };
    if (parentId) {
      node.parentId = parentId;
      node.extent = "parent";
    }
    out.push(node);
  }
  return out;
};

/** Top-level extent of a laid-out graph. */
const extent = (nodes: readonly Node[]): { width: number; height: number } => {
  let width = 0;
  let height = 0;
  for (const n of nodes) {
    if (n.parentId) continue;
    width = Math.max(width, n.position.x + (n.width ?? 0));
    height = Math.max(height, n.position.y + (n.height ?? 0));
  }
  return { width, height };
};

/**
 * Compound layouts read left to right but grow into long strips; for
 * a canvas of the given aspect ratio (width / height) lay the graph
 * out both rightwards and downwards and keep whichever fits larger.
 */
export const pickByAspect = (
  candidates: readonly LayoutResult[],
  aspect: number,
): LayoutResult => {
  let best = candidates[0]!;
  let bestScale = -1;
  for (const c of candidates) {
    const { width, height } = extent(c.nodes);
    const scale = Math.min(
      aspect / Math.max(width, 1),
      1 / Math.max(height, 1),
    );
    if (scale > bestScale + 1e-9) {
      best = c;
      bestScale = scale;
    }
  }
  return best;
};

export const layoutNested = async (
  model: Model,
  expanded: ReadonlySet<string>,
  aspect?: number,
): Promise<LayoutResult> => {
  if (aspect === undefined) return layoutNestedIn(model, expanded, "RIGHT");
  const candidates = await Promise.all([
    layoutNestedIn(model, expanded, "RIGHT"),
    layoutNestedIn(model, expanded, "DOWN"),
  ]);
  return pickByAspect(candidates, aspect);
};

const layoutNestedIn = async (
  model: Model,
  expanded: ReadonlySet<string>,
  direction: "RIGHT" | "DOWN",
): Promise<LayoutResult> => {
  const { rootBoundaries, standalone } = collectStandaloneAndRoots(model);
  const parentMap = buildParentMap(model);
  const relations = resolveRelations(model, (n) => {
    const kind = kindOf(model, n);
    return kind && visibleEndpoint(n, kind, expanded, parentMap);
  });
  const tree = buildNestedTree(
    model,
    expanded,
    rootBoundaries,
    standalone,
    toElkEdges(relations),
  );
  tree.layoutOptions["elk.direction"] = direction;
  const result = await runElkLayout<ElkResultNode>(tree);
  const nodes = flattenElkResult(
    result.children ?? [],
    model,
    expanded,
    undefined,
  );
  return { nodes, edges: toFlowEdges(relations, collectEdgeResults(result)) };
};

/** ----------------------------------------------------------------
 *  Drill into a boundary — the C4 container / component view.
 *  ---------------------------------------------------------------- */

/** The boundary chain from `name` up to the root, innermost first. */
export const ancestorsOf = (model: Model, name: string): string[] => {
  const parentMap = buildParentMap(model);
  const chain: string[] = [];
  for (let n: string | undefined = name; n !== undefined; ) {
    if (model.boundaries[n]) chain.push(n);
    n = parentMap.get(n);
  }
  return chain;
};

/**
 * What a drilled-in view shows: the scope as a frame around its own
 * children, plus every node outside it that one of those children
 * talks to. An outside element is represented by its ancestor that
 * sits next to one of the scope's ancestors — a container view of
 * Orders shows the Payment *system*, a component view of Orders API
 * shows its sibling Orders DB container. Only relationships with one
 * end inside the scope are drawn.
 */
export const drillScope = (
  model: Model,
  scopeName: string,
): {
  readonly neighbourBoundaries: readonly Boundary[];
  readonly neighbourElements: readonly Element[];
  readonly relations: readonly ScopeRelation[];
} => {
  const parentMap = buildParentMap(model);
  const scopeChain = new Set(ancestorsOf(model, scopeName));
  const inside = (name: string): boolean => {
    for (let n: string | undefined = name; n !== undefined; ) {
      if (n === scopeName) return true;
      n = parentMap.get(n);
    }
    return false;
  };
  const expanded = new Set([scopeName]);
  const ownerOf = (name: string): Owner | undefined => {
    const startKind = kindOf(model, name);
    if (!startKind) return undefined;
    if (inside(name)) {
      return visibleEndpoint(name, startKind, expanded, parentMap);
    }
    let current = name;
    let kind = startKind;
    for (;;) {
      const parent = parentMap.get(current);
      if (parent === undefined || scopeChain.has(parent)) {
        return { kind, name: current };
      }
      current = parent;
      kind = "boundary";
    }
  };
  const isInside = (kind: Owner["kind"], name: string): boolean =>
    kind === "element" ? inside(name) : name !== scopeName && inside(name);
  const relations = resolveRelations(model, ownerOf).filter(
    (r) => isInside(r.fromKind, r.from) || isInside(r.toKind, r.to),
  );
  const boundaryNames = new Set<string>();
  const elementNames = new Set<string>();
  for (const r of relations) {
    for (const [kind, name] of [
      [r.fromKind, r.from],
      [r.toKind, r.to],
    ] as const) {
      if (isInside(kind, name)) continue;
      (kind === "boundary" ? boundaryNames : elementNames).add(name);
    }
  }
  return {
    neighbourBoundaries: [...boundaryNames]
      .map((n) => model.boundaries[n])
      .filter((b): b is Boundary => Boolean(b)),
    neighbourElements: [...elementNames]
      .map((n) => model.elements[n])
      .filter((e): e is Element => Boolean(e)),
    relations,
  };
};

/** Drill mode: the landscape at the top, a framed scope below it. */
export const layoutDrill = async (
  model: Model,
  scopeName: string | null,
  aspect?: number,
): Promise<LayoutResult> => {
  const scope = scopeName ? model.boundaries[scopeName] : undefined;
  if (!scope) {
    return layoutScope(sliceModel(model, [{ kind: "landscape" }]), aspect);
  }
  if (aspect === undefined) return layoutDrillIn(model, scope, "RIGHT");
  const candidates = await Promise.all([
    layoutDrillIn(model, scope, "RIGHT"),
    layoutDrillIn(model, scope, "DOWN"),
  ]);
  return pickByAspect(candidates, aspect);
};

const layoutDrillIn = async (
  model: Model,
  scope: Boundary,
  direction: "RIGHT" | "DOWN",
): Promise<LayoutResult> => {
  const { neighbourBoundaries, neighbourElements, relations } = drillScope(
    model,
    scope.name,
  );
  const expanded = new Set([scope.name]);
  const tree = buildNestedTree(
    model,
    expanded,
    [scope, ...neighbourBoundaries],
    neighbourElements,
    toElkEdges(relations),
  );
  tree.layoutOptions["elk.direction"] = direction;
  const result = await runElkLayout<ElkResultNode>(tree);
  const nodes = flattenElkResult(
    result.children ?? [],
    model,
    expanded,
    undefined,
    false,
  );
  return { nodes, edges: toFlowEdges(relations, collectEdgeResults(result)) };
};

/**
 * Flat mode = every boundary in the model is expanded from the
 * start. Use this for a single overview rendering of the full
 * tree (good for print / read-only big-picture view).
 */
export const layoutFlat = (
  model: Model,
  aspect?: number,
): Promise<LayoutResult> => {
  const everyBoundary = new Set(Object.keys(model.boundaries));
  return layoutNested(model, everyBoundary, aspect);
};
