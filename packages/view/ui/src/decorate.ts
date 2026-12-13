import type { Edge, Node } from "@xyflow/svelte";

import type { IconName } from "./icons.ts";
import type { EdgeData, Identity } from "./layout.ts";
import type {
  BoundaryKind,
  ChangeAction,
  Model,
  SourceLocation,
} from "./types.ts";

/**
 * Pure view-state → canvas decoration. App.svelte owns the state;
 * everything that turns it into node rings, badges, dimming and edge
 * tones lives here so it can be unit-tested without a DOM.
 *
 * De-emphasis is always a colour step (`dim` nodes, `faint` edges),
 * never opacity — text stays readable (see DESIGN.md).
 */

export type RingTone = "err" | "warn" | "add" | "mod" | "accent";

export interface NodeBadge {
  readonly tone: "err" | "warn" | "add" | "mod" | "neutral";
  readonly icon?: IconName;
  readonly text?: string;
  readonly title: string;
}

export interface NodeDecoration {
  dim?: boolean;
  /** Two relationships from the focused node: outlined, unfilled. */
  near?: boolean;
  selected?: boolean;
  ring?: RingTone | null;
  ringDashed?: boolean;
  /** In the baseline, gone from the current model (Changes layer). */
  removed?: boolean;
  badge?: NodeBadge | null;
}

/** Edge tones, quietest first. `normal` is quieter than any node. */
export type EdgeTone =
  | "faint"
  | "normal"
  | "strong"
  | "accent"
  | "err"
  | "add"
  | "mod"
  | "removed";

export type EdgeFilter = "all" | "cross-boundary";

export type FocusDepth = 0 | 1 | 2;

export interface DecorationState {
  /** `e:<name>` / `b:<name>` of the selected node, if any. */
  readonly selectedNodeId: string | null;
  readonly selectedEdgeId: string | null;
  readonly hoveredNodeId: string | null;
  /** Focus depth around the selection: 0 off, 1 or 2 relationships.
   *  Within 1 hop stays as is, the 2nd hop is outlined, anything
   *  further is dimmed. */
  readonly focus: FocusDepth;
  readonly edgeFilter: EdgeFilter;
  /** Element names in the smallest cycle (Issues layer on). */
  readonly cycleMembers: ReadonlySet<string>;
  /** Show only the cycle: everything outside it is dimmed. */
  readonly cycleFocus: boolean;
  /** `locationKey`s that rule violations point at (Issues layer on);
   *  an edge whose relationship sits there is drawn as violating. */
  readonly violationSpots: ReadonlySet<string>;
  /** Issue counts per visible node id (Issues layer on) — see
   *  `issueCountsByNode`. */
  readonly issueCounts: ReadonlyMap<string, IssueCount>;
  readonly elementDiff: ReadonlyMap<string, ChangeAction>;
  readonly boundaryDiff: ReadonlyMap<string, ChangeAction>;
  /** `from->to` element-name pairs. */
  readonly relationDiff: ReadonlyMap<string, ChangeAction>;
}

export interface IssueCount {
  readonly errors: number;
  readonly warnings: number;
}

export interface IssueTarget {
  readonly kind: "element" | "boundary";
  readonly name: string;
  readonly severity: "error" | "warning";
}

/**
 * Pin each issue to the deepest node on the canvas that contains its
 * target: the node itself, or the collapsed boundary it hides in.
 * Issues whose target is not on the canvas at all are dropped — the
 * Issues list still shows them.
 */
export const issueCountsByNode = (
  nodes: readonly Pick<Node, "id">[],
  model: Model,
  targets: readonly IssueTarget[],
): Map<string, IssueCount> => {
  const onCanvas = new Set(nodes.map((n) => n.id));
  const parent = new Map<string, string>();
  for (const b of Object.values(model.boundaries)) {
    for (const c of b.boundaryNames) parent.set(c, b.name);
    for (const e of b.elementNames) parent.set(e, b.name);
  }
  const out = new Map<string, IssueCount>();
  for (const t of targets) {
    let id: string | null = null;
    let name: string | undefined = t.name;
    let prefix = t.kind === "element" ? "e:" : "b:";
    while (name !== undefined) {
      if (onCanvas.has(prefix + name)) {
        id = prefix + name;
        break;
      }
      name = parent.get(name);
      prefix = "b:";
    }
    if (!id) continue;
    const prev = out.get(id) ?? { errors: 0, warnings: 0 };
    out.set(id, {
      errors: prev.errors + (t.severity === "error" ? 1 : 0),
      warnings: prev.warnings + (t.severity === "warning" ? 1 : 0),
    });
  }
  return out;
};

const issueBadge = (c: IssueCount): NodeBadge => {
  const total = c.errors + c.warnings;
  const parts: string[] = [];
  if (c.errors)
    parts.push(`${c.errors} ${c.errors === 1 ? "error" : "errors"}`);
  if (c.warnings)
    parts.push(`${c.warnings} ${c.warnings === 1 ? "warning" : "warnings"}`);
  return {
    tone: c.errors ? "err" : "warn",
    text: String(total),
    title: parts.join(", "),
  };
};

export const relationKey = (from: string, to: string): string =>
  `${from}->${to}`;

const DIFF_RING: Readonly<
  Record<
    ChangeAction,
    { ring: RingTone | null; dashed: boolean; badge: NodeBadge | null }
  >
> = {
  added: {
    ring: "add",
    dashed: false,
    badge: { tone: "add", icon: "plus", title: "Added" },
  },
  modified: {
    ring: "mod",
    dashed: false,
    badge: { tone: "mod", icon: "tilde", title: "Modified" },
  },
  renamed: {
    ring: "mod",
    dashed: true,
    badge: { tone: "mod", icon: "tilde", title: "Renamed" },
  },
  moved: {
    ring: "mod",
    dashed: true,
    badge: { tone: "mod", icon: "tilde", title: "Moved" },
  },
  // Removed has no hue: ghosted, struck through, a minus badge.
  removed: {
    ring: null,
    dashed: false,
    badge: { tone: "neutral", icon: "minus", title: "Removed" },
  },
};

/**
 * Relationship distance from `nodeId` to every node within `max`
 * hops, edges taken in both directions. The node itself is 0.
 */
export const hopDistances = (
  edges: readonly Pick<Edge, "source" | "target">[],
  nodeId: string,
  max: number,
): Map<string, number> => {
  const adj = new Map<string, string[]>();
  const link = (a: string, b: string): void => {
    const list = adj.get(a);
    if (list) list.push(b);
    else adj.set(a, [b]);
  };
  for (const e of edges) {
    link(e.source, e.target);
    link(e.target, e.source);
  }
  const dist = new Map([[nodeId, 0]]);
  let frontier = [nodeId];
  for (let d = 1; d <= max && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const n of adj.get(id) ?? []) {
        if (dist.has(n)) continue;
        dist.set(n, d);
        next.push(n);
      }
    }
    frontier = next;
  }
  return dist;
};

const focusDistances = (
  edges: readonly Edge[],
  s: DecorationState,
): Map<string, number> | null =>
  s.focus && s.selectedNodeId
    ? hopDistances(edges, s.selectedNodeId, s.focus)
    : null;

const nodeDiff = (id: string, s: DecorationState): ChangeAction | undefined => {
  const name = id.slice(2);
  if (id.startsWith("e:")) return s.elementDiff.get(name);
  if (id.startsWith("b:")) return s.boundaryDiff.get(name);
  return undefined;
};

/** `file:line:col` — how a violation is matched to a relationship. */
export const locationKey = (loc: SourceLocation): string =>
  `${loc.file}:${loc.start.line}:${loc.start.col}`;

const isExpandedBoundary = (n: Node): boolean =>
  n.type === "boundary" && Boolean((n.data as { expanded?: boolean }).expanded);

export const decorateNodes = (
  nodes: readonly Node[],
  edges: readonly Edge[],
  s: DecorationState,
): Node[] => {
  const dist = focusDistances(edges, s);
  return nodes.map((n) => {
    const deco: NodeDecoration = { selected: n.id === s.selectedNodeId };
    const diff = nodeDiff(n.id, s);
    if (diff) {
      const d = DIFF_RING[diff];
      deco.ring = d.ring;
      deco.ringDashed = d.dashed;
      deco.badge = d.badge;
      if (diff === "removed") deco.removed = true;
    } else if (s.issueCounts.has(n.id)) {
      const c = s.issueCounts.get(n.id)!;
      deco.ring = c.errors ? "err" : "warn";
      deco.ringDashed = !c.errors;
      deco.badge = issueBadge(c);
    } else if (n.id.startsWith("e:") && s.cycleMembers.has(n.id.slice(2))) {
      deco.badge = {
        tone: "err",
        icon: "cycle",
        title: "In a dependency cycle",
      };
    }
    if (
      s.cycleFocus &&
      !isExpandedBoundary(n) &&
      !(n.id.startsWith("e:") && s.cycleMembers.has(n.id.slice(2)))
    ) {
      deco.dim = true;
    } else if (dist && !isExpandedBoundary(n)) {
      const d = dist.get(n.id);
      if (d === undefined) deco.dim = true;
      else if (d === 2) deco.near = true;
    }
    return { ...n, data: { ...n.data, ...deco } };
  });
};

const edgeEndNames = (e: Edge): [string, string] | null =>
  e.source.startsWith("e:") && e.target.startsWith("e:")
    ? [e.source.slice(2), e.target.slice(2)]
    : null;

export const edgeTone = (
  e: Edge,
  s: DecorationState,
  /** Focus distances from `decorateEdges`; without them a focused
   *  view quietens every edge not touching the selection. */
  dist: ReadonlyMap<string, number> | null = null,
): EdgeTone => {
  if (e.id === s.selectedEdgeId) return "accent";
  const ends = edgeEndNames(e);
  const diff = ends
    ? s.relationDiff.get(relationKey(ends[0], ends[1]))
    : undefined;
  if (diff === "added") return "add";
  if (diff === "removed") return "removed";
  if (diff === "modified" || diff === "renamed" || diff === "moved")
    return "mod";
  if (ends && s.cycleMembers.has(ends[0]) && s.cycleMembers.has(ends[1]))
    return "err";
  if (s.cycleFocus) return "faint";
  if (s.violationSpots.size) {
    const rels = (e.data as Partial<EdgeData> | undefined)?.relations ?? [];
    if (
      rels.some(
        (r) =>
          r.sourceLocation &&
          s.violationSpots.has(locationKey(r.sourceLocation)),
      )
    )
      return "err";
  }
  const anchor = s.hoveredNodeId ?? s.selectedNodeId;
  const incident =
    anchor !== null && (e.source === anchor || e.target === anchor);
  if (incident) return "strong";
  if (s.focus && s.selectedNodeId) {
    if (!dist) return "faint";
    // Inside the focused neighbourhood: both ends reached, one of
    // them strictly closer, so the edge is on a shortest path.
    const a = dist.get(e.source);
    const b = dist.get(e.target);
    return a !== undefined && b !== undefined && a !== b ? "normal" : "faint";
  }
  const cross = Boolean(
    (e.data as Partial<EdgeData> | undefined)?.crossBoundary,
  );
  if (s.edgeFilter === "cross-boundary" && !cross) return "faint";
  return "normal";
};

export const decorateEdges = (
  edges: readonly Edge[],
  s: DecorationState,
): Edge[] => {
  const dist = focusDistances(edges, s);
  return edges.map((e) => ({
    ...e,
    data: { ...e.data, tone: edgeTone(e, s, dist) },
  }));
};

/** ----------------------------------------------------------------
 *  View card: title, counts, legend.
 *  ---------------------------------------------------------------- */

export type ViewMode = "drill" | "expand" | "flat";

const VIEW_OF_BOUNDARY: Readonly<Record<BoundaryKind, string>> = {
  Enterprise: "System landscape view",
  System: "Container view",
  Container: "Component view",
  Component: "Code view",
};

export const viewTitle = (
  mode: ViewMode,
  breadcrumb: readonly {
    kind: "landscape" | "boundary";
    name?: string;
    label?: string;
  }[],
  model: Model | null,
): string => {
  const workspace = model?.workspace?.name;
  if (mode === "expand")
    return workspace ? `Expand view: ${workspace}` : "Expand view";
  if (mode === "flat")
    return workspace ? `Flat view: ${workspace}` : "Flat view";
  const top = breadcrumb[breadcrumb.length - 1];
  if (!top || top.kind === "landscape") return "System landscape view";
  const b = top.name ? model?.boundaries[top.name] : undefined;
  const kind = b ? VIEW_OF_BOUNDARY[b.kind] : "View";
  return `${kind}: ${top.label ?? b?.label ?? top.name ?? ""}`;
};

const CHILD_NOUNS: Readonly<Record<BoundaryKind, [string, string]>> = {
  Enterprise: ["system", "systems"],
  System: ["container", "containers"],
  Container: ["component", "components"],
  Component: ["element", "elements"],
};

const plural = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

/**
 * The view card's counts line. Drilled into a boundary it reads like a
 * C4 diagram key: `3 containers, 4 neighbours, 7 relationships`.
 */
/**
 * What the canvas does not show because it sits inside a collapsed
 * boundary, at any depth: `6 hidden inside systems`, or null.
 */
export const hiddenElements = (
  nodes: readonly Node[],
  model: Model,
): string | null => {
  const count = (name: string): number => {
    const b = model.boundaries[name];
    if (!b) return 0;
    return (
      b.elementNames.length +
      b.boundaryNames.reduce((sum, child) => sum + count(child), 0)
    );
  };
  const collapsed = nodes
    .filter((n) => n.type === "boundary" && !isExpandedBoundary(n))
    .map((n) => n.id.slice(2));
  const total = collapsed.reduce((sum, name) => sum + count(name), 0);
  if (!total) return null;
  const allSystems = collapsed.every(
    (name) => model.boundaries[name]?.kind === "System",
  );
  return `${total}\u00a0hidden inside ${allSystems ? "systems" : "boundaries"}`;
};

export const viewCounts = (
  nodes: readonly Node[],
  edges: readonly Edge[],
  scope?: { readonly name: string; readonly kind: BoundaryKind },
  /** From `hiddenElements`; appended outside a drilled scope. */
  hidden: string | null = null,
): string => {
  if (scope) {
    const frame = `b:${scope.name}`;
    const inside = nodes.filter((n) => n.parentId === frame).length;
    const outside = nodes.filter(
      (n) => n.id !== frame && n.parentId !== frame,
    ).length;
    const [one, many] = CHILD_NOUNS[scope.kind];
    const parts = [plural(inside, one, many)];
    if (outside) parts.push(plural(outside, "neighbour", "neighbours"));
    parts.push(plural(edges.length, "relationship", "relationships"));
    return parts.join(", ");
  }
  const elements = nodes.filter((n) => !isExpandedBoundary(n)).length;
  const boundaries = nodes.filter(isExpandedBoundary).length;
  const parts = [plural(elements, "element", "elements")];
  if (boundaries) parts.push(plural(boundaries, "boundary", "boundaries"));
  parts.push(plural(edges.length, "relationship", "relationships"));
  if (hidden) parts.push(hidden);
  return parts.join(", ");
};

export type LegendKey =
  | "person"
  | "system"
  | "container"
  | "component"
  | "db"
  | "queue"
  | "external"
  | "boundary"
  | "rel"
  | "ring-add"
  | "ring-mod"
  | "ring-err"
  | "ring-warn"
  | "removed"
  | "rel-removed"
  | "rel-add"
  | "rel-mod"
  | "rel-err"
  | "selected"
  | "focus-near"
  | "focus-far";

export interface LegendRow {
  readonly key: LegendKey;
  readonly label: string;
}

const IDENTITY_LABEL: Readonly<Record<Identity, string>> = {
  person: "Person",
  system: "Software system",
  container: "Container",
  component: "Component",
  external: "External",
};

/** Legend rows for what is on the canvas right now, in C4 order. */
export const legendRows = (
  nodes: readonly Node[],
  edges: readonly Edge[],
): LegendRow[] => {
  const seen = new Set<string>();
  for (const n of nodes) {
    const d = n.data as {
      identity?: Identity;
      shape?: string;
      expanded?: boolean;
      ring?: RingTone | null;
    };
    if (n.type === "boundary") seen.add(d.expanded ? "boundary" : "system");
    else if (d.shape === "db" && d.identity !== "external") seen.add("db");
    else if (d.shape === "queue" && d.identity !== "external")
      seen.add("queue");
    else if (d.identity) seen.add(d.identity);
    if (d.ring && d.ring !== "accent") seen.add(`ring-${d.ring}`);
    const deco = n.data as NodeDecoration;
    if (deco.removed) seen.add("removed");
    if (deco.near) seen.add("focus-near");
    if (deco.selected) seen.add("selected");
    if (deco.dim) seen.add("focus-far");
  }
  for (const e of edges) {
    const tone = (e.data as { tone?: EdgeTone } | undefined)?.tone;
    if (
      tone === "add" ||
      tone === "mod" ||
      tone === "err" ||
      tone === "removed"
    )
      seen.add(`rel-${tone}`);
  }
  const rows: LegendRow[] = [];
  const add = (key: LegendKey, label: string): void => {
    if (seen.has(key)) rows.push({ key, label });
  };
  for (const id of ["person", "system", "container", "component"] as const) {
    add(id, IDENTITY_LABEL[id]);
  }
  add("db", "Database");
  add("queue", "Queue");
  add("external", IDENTITY_LABEL.external);
  add("boundary", "Boundary");
  if (edges.length) rows.push({ key: "rel", label: "Relationship" });
  add("ring-add", "Added");
  add("ring-mod", "Modified");
  add("removed", "Removed");
  add("rel-add", "Added relationship");
  add("rel-mod", "Modified relationship");
  add("rel-removed", "Removed relationship");
  add("ring-err", "Rule violation");
  add("ring-warn", "Model warning");
  add("rel-err", "Violating relationship");
  add("selected", "Selected");
  add("focus-near", "2 hops");
  add("focus-far", seen.has("focus-near") ? "Further" : "Out of focus");
  return rows;
};
