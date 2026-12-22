import type {
  Boundary,
  Element,
  ElementKind,
  Model,
  Relation,
  SourcedRelation,
} from "./model";
import {
  allElements,
  allRelations,
  boundaryEnd,
  getBoundary,
  nestingOf,
} from "./model";
import { dependencyCycles } from "./rules/lib/cycles";
import { hasTag, isAsyncRelation, storeBehind } from "./rules/lib/elementRoles";
import { matchesAnyName } from "./rules/lib/namingPatterns";

export interface CouplingRelation {
  readonly from: string;
  readonly to: string;
}

/** Sync/async classification for a single relation. */
export type RelationStyle = "sync" | "async" | "unspecified";

export interface BoundaryAnalysis {
  readonly name: string;
  readonly label: string;
  /** Edges that start and end inside this boundary's transitive element
   *  set (its own elements plus those of nested sub-boundaries, at any
   *  depth). */
  readonly cohesion: number;
  /** Edges that start inside this boundary's transitive element set and
   *  end outside it. Each boundary is measured independently — an edge
   *  can be coupling for a nested boundary and cohesion for its parent. */
  readonly coupling: number;
  /** Of `coupling`, how many are classified as synchronous interactions. */
  readonly syncCoupling: number;
  readonly asyncCoupling: number;
  readonly unspecifiedCoupling: number;
  /** `cohesion / (cohesion + coupling)` — 1.0 = pure cluster, 0.0 = boundary
   *  is fiction over a chatty graph. `null` when both numerator and
   *  denominator are 0 (empty boundary). */
  readonly ratio: number | null;
  readonly couplingRelations: readonly CouplingRelation[];
}

/**
 * Mutable builder for the analyzer's internal accumulation pass — the
 * public `BoundaryAnalysis` is readonly. A finished builder is structurally
 * assignable to `BoundaryAnalysis`, so callers hand it back unchanged.
 */
interface MutableBoundaryAnalysis {
  name: string;
  label: string;
  cohesion: number;
  coupling: number;
  syncCoupling: number;
  asyncCoupling: number;
  unspecifiedCoupling: number;
  ratio: number | null;
  couplingRelations: CouplingRelation[];
}

export interface DatabasesInfo {
  readonly count: number;
  readonly consumes: number;
}

export interface ElementCoupling {
  readonly name: string;
  readonly count: number;
}

export interface CyclesInfo {
  /** Number of strongly-connected components with > 1 element. Self-loops
   *  (single-element cycles) are surfaced by `validateModel` as
   *  `self-relation` issues and excluded from this count to avoid
   *  double-counting. */
  readonly count: number;
  /** Element names of a shortest directed cycle, in edge direction —
   *  `[a, b, c]` reads `a → b → c → a`. `null` when no cycles exist. */
  readonly smallest: readonly string[] | null;
}

export interface RelationStyleCounts {
  readonly sync: number;
  readonly async: number;
  readonly unspecified: number;
}

export interface AnalysisReport {
  readonly elementsCount: number;
  /** Per-`ElementKind` count — sanity overview ("we have 12 Containers and
   *  3 ContainerDbs"). */
  readonly elementsByKind: Readonly<Partial<Record<ElementKind, number>>>;
  readonly databases: DatabasesInfo;
  /** Sync / async / unspecified breakdown of all relations in the model.
   *  Classified by tag first, then by `analyze.{syncTechnologies,asyncTechnologies}`
   *  fallback if configured. */
  readonly relationsByStyle: RelationStyleCounts;
  readonly boundaries: readonly BoundaryAnalysis[];
  /** Top-N elements by incoming relations (afferent coupling). Honours
   *  `analyze.exclude` to drop infrastructure noise from the ranking. */
  readonly fanIn: readonly ElementCoupling[];
  /** Top-N elements by outgoing relations (efferent coupling). Same
   *  `exclude` rules as `fanIn`. */
  readonly fanOut: readonly ElementCoupling[];
  readonly cycles: CyclesInfo;
}

export interface AnalyzedArchitecture {
  readonly model: Model;
  readonly report: AnalysisReport;
}

/**
 * Analyzer configuration. All fields optional — defaults give pure
 * tag-driven classification with no exclude filter and `topN = 5`.
 *
 * Plumbed from `aact.config.ts → analyze` at the CLI layer; library
 * users pass directly to `analyzeArchitecture(model, options)`.
 */
export interface AnalyzeOptions {
  /** Technology substrings (case-insensitive) that classify a relation
   *  as synchronous when it has no explicit `sync`/`async` tag.
   *  Empty by default — opt-in only. Matched against `Relation.technology`. */
  readonly syncTechnologies?: readonly string[];
  /** Technology substrings (case-insensitive) for async fallback.
   *  Empty by default. */
  readonly asyncTechnologies?: readonly string[];
  /** Filter noise (shared infra, libraries) from element-level fan-in /
   *  fan-out rankings. Does NOT affect boundary cohesion/coupling or
   *  cycle detection — those are structural and the excluded element's
   *  edges still count for other elements. */
  readonly exclude?: {
    readonly tags?: readonly string[];
    readonly namePatterns?: readonly string[];
  };
  /** How many top fan-in / fan-out hotspots to surface. Default 5. */
  readonly topN?: number;
}

const DEFAULT_TOP_N = 5;

const matchesAnyTech = (tech: string, patterns: readonly string[]): boolean => {
  const lower = tech.toLowerCase();
  return patterns.some((p) => lower.includes(p.toLowerCase()));
};

const classifyStyle = (
  relation: Relation,
  options: AnalyzeOptions | undefined,
): RelationStyle => {
  // Tag is the explicit, DSL-portable signal — Structurizr DSL emits
  // `async` from `interactionStyle: "Asynchronous"`, PUML users tag
  // manually. Always preferred over the technology heuristic.
  if (isAsyncRelation(relation)) return "async";
  if (hasTag(relation.tags, "sync")) return "sync";
  const tech = relation.technology;
  if (!tech) return "unspecified";
  const sync = options?.syncTechnologies ?? [];
  const async = options?.asyncTechnologies ?? [];
  if (async.length > 0 && matchesAnyTech(tech, async)) return "async";
  if (sync.length > 0 && matchesAnyTech(tech, sync)) return "sync";
  return "unspecified";
};

/** Relations of the model, each dependency once: one written on both
 *  levels (`shop -> crm` and `shop.api -> crm.web`) counts on the lower. */
const distinctRelations = (model: Model): SourcedRelation[] => {
  const nesting = nestingOf(model);
  return allRelations(model).filter(
    (r) => !nesting.isDetailed(r.from.name, r.relation),
  );
};

const incrementStyleBucket = (
  boundary: MutableBoundaryAnalysis,
  style: RelationStyle,
): void => {
  if (style === "sync") boundary.syncCoupling++;
  else if (style === "async") boundary.asyncCoupling++;
  else boundary.unspecifiedCoupling++;
};

/**
 * Boundaries each element belongs to, at any depth: the ones that list
 * it plus everything they are nested in. A boundary belongs to itself, so
 * that relations written on it count as its own. The `visited` guard keeps a
 * malformed (cyclic) nesting from recursing forever — `validateModel`
 * reports the cycle separately.
 */
const boundariesByElement = (
  model: Model,
): ReadonlyMap<string, ReadonlySet<string>> => {
  const byElement = new Map<string, Set<string>>();
  const collect = (
    owner: string,
    boundary: Boundary,
    visited: Set<string>,
  ): void => {
    if (visited.has(boundary.name)) return;
    visited.add(boundary.name);
    const names = boundaryEnd(model, boundary.name)
      ? [boundary.name, ...boundary.elementNames]
      : boundary.elementNames;
    for (const name of names) {
      const owners = byElement.get(name) ?? new Set();
      owners.add(owner);
      byElement.set(name, owners);
    }
    for (const childName of boundary.boundaryNames) {
      const child = getBoundary(model, childName);
      if (child) collect(owner, child, visited);
    }
  };
  for (const boundary of Object.values(model.boundaries)) {
    collect(boundary.name, boundary, new Set());
  }
  return byElement;
};

const computeRatio = (cohesion: number, coupling: number): number | null => {
  const total = cohesion + coupling;
  if (total === 0) return null;
  return cohesion / total;
};

const NO_BOUNDARIES: ReadonlySet<string> = new Set();

/**
 * One pass over the relations: only the boundaries around the source are
 * touched. Each is classified independently — a nested boundary's
 * numbers are never pushed into its parent:
 *   - both ends inside → cohesion;
 *   - source inside, target outside → coupling (efferent);
 *   - source outside → not this boundary's edge.
 */
const analyzeBoundaries = (
  model: Model,
  relations: readonly SourcedRelation[],
  styles: ReadonlyMap<Relation, RelationStyle>,
): BoundaryAnalysis[] => {
  const results = new Map<string, MutableBoundaryAnalysis>(
    Object.values(model.boundaries).map((boundary) => [
      boundary.name,
      {
        name: boundary.name,
        label: boundary.label,
        cohesion: 0,
        coupling: 0,
        syncCoupling: 0,
        asyncCoupling: 0,
        unspecifiedCoupling: 0,
        ratio: null,
        couplingRelations: [],
      },
    ]),
  );
  const byElement = boundariesByElement(model);
  for (const { from, relation } of relations) {
    const around = byElement.get(relation.to) ?? NO_BOUNDARIES;
    for (const name of byElement.get(from.name) ?? NO_BOUNDARIES) {
      const result = results.get(name)!;
      if (around.has(name)) {
        result.cohesion++;
        continue;
      }
      result.coupling++;
      incrementStyleBucket(result, styles.get(relation) ?? "unspecified");
      result.couplingRelations.push({ from: from.name, to: relation.to });
    }
  }
  for (const r of results.values()) {
    r.ratio = computeRatio(r.cohesion, r.coupling);
  }
  return [...results.values()];
};

const analyzeDatabases = (
  model: Model,
  relations: readonly SourcedRelation[],
): DatabasesInfo => {
  // A database drawn with its tables is one database, not its tables.
  const databases = new Set(
    [...allElements(model), ...Object.values(model.boundaries)].flatMap(
      ({ name }) => storeBehind(model, name, "database") ?? [],
    ),
  );
  const consumes = relations.filter(({ from, relation }) => {
    const db = storeBehind(model, relation.to, "database");
    return (
      db &&
      (db.name === relation.to ||
        db !== storeBehind(model, from.name, "database"))
    );
  }).length;
  return { count: databases.size, consumes };
};

const countByKind = (model: Model): Partial<Record<ElementKind, number>> => {
  const out: Partial<Record<ElementKind, number>> = {};
  for (const el of allElements(model)) {
    out[el.kind] = (out[el.kind] ?? 0) + 1;
  }
  return out;
};

const isExcluded = (
  el: Element,
  options: AnalyzeOptions | undefined,
): boolean => {
  const tags = options?.exclude?.tags;
  if (tags?.some((t) => el.tags.includes(t))) return true;
  const patterns = options?.exclude?.namePatterns;
  if (patterns && patterns.length > 0 && matchesAnyName(el.name, patterns)) {
    return true;
  }
  return false;
};

const topN = <T extends { count: number }>(
  items: readonly T[],
  n: number,
): T[] =>
  [...items]
    .filter((it) => it.count > 0)
    .sort((a, b) => b.count - a.count || 0)
    // Library callers bypass config validation: a negative `n` would
    // make `slice` drop items from the end instead of returning none.
    .slice(0, Math.max(0, n));

const analyzeHotspots = (
  model: Model,
  relations: readonly SourcedRelation[],
  options: AnalyzeOptions | undefined,
): { fanIn: ElementCoupling[]; fanOut: ElementCoupling[] } => {
  const elements = allElements(model);
  const elementNames = new Set(elements.map((e) => e.name));
  const inCounts = new Map<string, number>();
  const outCounts = new Map<string, number>();
  for (const el of elements) {
    outCounts.set(el.name, 0);
    inCounts.set(el.name, 0);
  }
  for (const { from, relation } of relations) {
    // Edges to dangling targets still count as outgoing — the relation
    // exists in source; validateModel surfaces the danglingness
    // separately. We just don't credit a non-existent element with
    // an incoming edge. Boundaries are not ranked.
    outCounts.set(from.name, (outCounts.get(from.name) ?? 0) + 1);
    if (elementNames.has(relation.to)) {
      inCounts.set(relation.to, (inCounts.get(relation.to) ?? 0) + 1);
    }
  }
  const limit = options?.topN ?? DEFAULT_TOP_N;
  const eligible = elements.filter((e) => !isExcluded(e, options));
  const fanIn = topN(
    eligible.map((e) => ({ name: e.name, count: inCounts.get(e.name) ?? 0 })),
    limit,
  );
  const fanOut = topN(
    eligible.map((e) => ({ name: e.name, count: outCounts.get(e.name) ?? 0 })),
    limit,
  );
  return { fanIn, fanOut };
};

/**
 * Cycles of the element graph: strongly connected components of more
 * than one element ("distributed monolith" risk). A single element with
 * a self-relation is surfaced by `validateModel` as `self-relation` and
 * intentionally excluded here.
 */
const findCycles = (model: Model): CyclesInfo => {
  const nodes = [
    ...allElements(model),
    ...Object.values(model.boundaries).filter((b) =>
      boundaryEnd(model, b.name),
    ),
  ];
  const names = new Set(nodes.map((e) => e.name));
  const edges = new Map<string, readonly Relation[]>(
    nodes.map((e) => [
      e.name,
      (e.relations ?? []).filter((r) => names.has(r.to)),
    ]),
  );
  const { graph, components, nested, alsoNested } = dependencyCycles(
    model,
    edges,
  );
  const cycles = components.filter((c) => c.length > 1);
  let smallest: readonly string[] | null = null;
  for (const members of cycles) {
    smallest = shortestCycleIn(members, graph, smallest);
  }
  for (const { start, steps } of [...nested, ...alsoNested]) {
    if (smallest && smallest.length <= steps.length) continue;
    smallest = [start, ...steps.slice(0, -1).map((s) => s.to)];
  }
  return { count: cycles.length + nested.length, smallest };
};

/**
 * Shortest directed cycle inside one strongly connected component if it
 * beats `best`, in edge direction (`[a, b, c]` means `a → b → c → a`).
 * BFS from every member, confined to the component. Members are tried in
 * model declaration order so ties resolve deterministically. A search
 * stops at the depth where it can no longer win, so a big tangle costs
 * one full BFS and then short ones. A plain ring has one cycle; in any
 * other component every cycle has a member with a way out of it, so only
 * members with several relations are tried.
 */
const shortestCycleIn = (
  component: readonly string[],
  graph: ReadonlyMap<string, readonly Relation[]>,
  best: readonly string[] | null,
): readonly string[] | null => {
  const members = new Set(component);
  let shortest = best;
  const forks = component.filter(
    (name) =>
      new Set(
        graph
          .get(name)!
          .map((r) => r.to)
          .filter((to) => to !== name && members.has(to)),
      ).size > 1,
  );
  for (const start of forks.length > 0 ? forks : component.slice(0, 1)) {
    const limit = shortest?.length ?? Infinity;
    if (limit === 2) break;
    const found = cycleThrough(start, members, graph, limit);
    if (!found) continue;
    // Told from its first member in model order.
    const first = component.find((name) => found.includes(name))!;
    const at = found.indexOf(first);
    shortest = [...found.slice(at), ...found.slice(0, at)];
  }
  return shortest;
};

/** Shortest cycle through `start` with fewer than `limit` elements. */
const cycleThrough = (
  start: string,
  members: ReadonlySet<string>,
  graph: ReadonlyMap<string, readonly Relation[]>,
  limit: number,
): readonly string[] | undefined => {
  const parent = new Map<string, string>();
  /** Elements on the path from `start`, both ends included. */
  const length = new Map<string, number>([[start, 1]]);
  const queue: string[] = [start];
  for (const node of queue) {
    const nodeLength = length.get(node)!;
    if (nodeLength >= limit) return undefined;
    for (const { to } of graph.get(node)!) {
      // Self-loops are `self-relation` issues, not cycles here.
      if (!members.has(to) || to === node) continue;
      if (to === start) {
        const path = [node];
        while (path[0] !== start) path.unshift(parent.get(path[0])!);
        return path;
      }
      if (length.has(to)) continue;
      parent.set(to, node);
      length.set(to, nodeLength + 1);
      queue.push(to);
    }
  }
  return undefined;
};

const analyzeModel = (
  model: Model,
  options?: AnalyzeOptions,
): AnalysisReport => {
  const relations = distinctRelations(model);
  const styles = new Map<Relation, RelationStyle>(
    relations.map(({ relation }) => [
      relation,
      classifyStyle(relation, options),
    ]),
  );
  const counts = {
    sync: 0,
    async: 0,
    unspecified: 0,
  };
  for (const style of styles.values()) {
    counts[style]++;
  }

  const boundaries = analyzeBoundaries(model, relations, styles);
  const { fanIn, fanOut } = analyzeHotspots(model, relations, options);

  return {
    elementsCount: allElements(model).length,
    elementsByKind: countByKind(model),
    databases: analyzeDatabases(model, relations),
    relationsByStyle: counts,
    boundaries,
    fanIn,
    fanOut,
    cycles: findCycles(model),
  };
};

export const analyzeArchitecture = (
  model: Model,
  options?: AnalyzeOptions,
): AnalyzedArchitecture => ({
  model,
  report: analyzeModel(model, options),
});
