import type { Edge, Node } from "@xyflow/svelte";

import type { IconName } from "./icons.ts";
import type { EdgeData, Identity } from "./layout.ts";
import type { BoundaryKind, ChangeAction, Model } from "./types.ts";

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

export interface DecorationState {
  /** `e:<name>` / `b:<name>` of the selected node, if any. */
  readonly selectedNodeId: string | null;
  readonly selectedEdgeId: string | null;
  readonly hoveredNodeId: string | null;
  /** Quieten everything outside the selection's 1-hop neighbourhood. */
  readonly focus: boolean;
  readonly edgeFilter: EdgeFilter;
  /** Element names in the smallest cycle (Issues layer on). */
  readonly cycleMembers: ReadonlySet<string>;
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

/** Ids of the node plus every node one relationship away. */
export const neighbourhood = (
  edges: readonly Pick<Edge, "source" | "target">[],
  nodeId: string,
): Set<string> => {
  const out = new Set([nodeId]);
  for (const e of edges) {
    if (e.source === nodeId) out.add(e.target);
    if (e.target === nodeId) out.add(e.source);
  }
  return out;
};

const nodeDiff = (id: string, s: DecorationState): ChangeAction | undefined => {
  const name = id.slice(2);
  if (id.startsWith("e:")) return s.elementDiff.get(name);
  if (id.startsWith("b:")) return s.boundaryDiff.get(name);
  return undefined;
};

const isExpandedBoundary = (n: Node): boolean =>
  n.type === "boundary" && Boolean((n.data as { expanded?: boolean }).expanded);

export const decorateNodes = (
  nodes: readonly Node[],
  edges: readonly Edge[],
  s: DecorationState,
): Node[] => {
  const focusSet =
    s.focus && s.selectedNodeId ? neighbourhood(edges, s.selectedNodeId) : null;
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
    if (focusSet && !focusSet.has(n.id) && !isExpandedBoundary(n)) {
      deco.dim = true;
    }
    return { ...n, data: { ...n.data, ...deco } };
  });
};

const edgeEndNames = (e: Edge): [string, string] | null =>
  e.source.startsWith("e:") && e.target.startsWith("e:")
    ? [e.source.slice(2), e.target.slice(2)]
    : null;

export const edgeTone = (e: Edge, s: DecorationState): EdgeTone => {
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
  const anchor = s.hoveredNodeId ?? s.selectedNodeId;
  const incident =
    anchor !== null && (e.source === anchor || e.target === anchor);
  if (incident) return "strong";
  if (s.focus && s.selectedNodeId) return "faint";
  const cross = Boolean(
    (e.data as Partial<EdgeData> | undefined)?.crossBoundary,
  );
  if (s.edgeFilter === "cross-boundary" && !cross) return "faint";
  return "normal";
};

export const decorateEdges = (
  edges: readonly Edge[],
  s: DecorationState,
): Edge[] =>
  edges.map((e) => ({ ...e, data: { ...e.data, tone: edgeTone(e, s) } }));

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

const plural = (n: number, one: string, many: string): string =>
  `${n} ${n === 1 ? one : many}`;

export const viewCounts = (
  nodes: readonly Node[],
  edges: readonly Edge[],
): string => {
  const elements = nodes.filter((n) => !isExpandedBoundary(n)).length;
  const boundaries = nodes.filter(isExpandedBoundary).length;
  const parts = [plural(elements, "element", "elements")];
  if (boundaries) parts.push(plural(boundaries, "boundary", "boundaries"));
  parts.push(plural(edges.length, "relationship", "relationships"));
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
  | "rel-err";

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
    if ((n.data as NodeDecoration).removed) seen.add("removed");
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
  add("rel-err", "Dependency cycle");
  return rows;
};
