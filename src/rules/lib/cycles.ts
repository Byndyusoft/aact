import type { Model, Relation } from "../../model";
import { boundaryEnd, nestingOf } from "../../model";

/** An edge of a dependency graph — a `Relation`, or anything with a target. */
export interface DependencyEdge {
  readonly to: string;
}

/**
 * Strongly connected components with a cycle in them (more than one
 * member, or a self-relation), members in graph order, components by
 * their first member. Tarjan, iterative: a long call chain must not
 * overflow the stack. Every edge has to end at a node of the graph.
 */
export const cyclicComponents = (
  graph: ReadonlyMap<string, readonly DependencyEdge[]>,
): string[][] => {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: Set<string>[] = [];
  let counter = 0;

  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    // Each frame: node and the position of the next edge to explore.
    const frames: { node: string; edge: number }[] = [{ node: root, edge: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);

    while (frames.length > 0) {
      const frame = frames.at(-1)!;
      const edges = graph.get(frame.node)!;
      if (frame.edge < edges.length) {
        const next = edges[frame.edge++].to;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter++);
          stack.push(next);
          onStack.add(next);
          frames.push({ node: next, edge: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
        }
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent) {
        low.set(
          parent.node,
          Math.min(low.get(parent.node)!, low.get(frame.node)!),
        );
      }
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const members = new Set<string>();
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        members.add(member);
      } while (member !== frame.node);
      const cyclic =
        members.size > 1 ||
        graph.get(frame.node)!.some((r) => r.to === frame.node);
      if (cyclic) components.push(members);
    }
  }
  // Members, and components by their first member, in graph order.
  const order = new Map([...graph.keys()].map((n, i) => [n, i]));
  const byOrder = (a: string, b: string): number =>
    order.get(a)! - order.get(b)!;
  return components
    .map((members) => [...members].toSorted(byOrder))
    .toSorted((a, b) => byOrder(a[0], b[0]));
};

type Graph = ReadonlyMap<string, readonly Relation[]>;

const hasBoundaryEnd = (model: Model, from: string, to: string): boolean =>
  (boundaryEnd(model, from) ?? boundaryEnd(model, to)) !== undefined;

const edgeKey = (from: string, to: string): string =>
  JSON.stringify([from, to]);

/**
 * The graph without the relations of parents that a cycle one level down
 * already reports: with `shop.api ⇄ crm.web` in the source, `shop ⇄ crm`
 * is the same cycle seen from further away. A detailed relation whose
 * lower level has no cycle stays — `shop ⇄ crm` can be a cycle between
 * the systems without being one between their containers.
 */
const withoutRepeats = (model: Model, graph: Graph): Graph => {
  const { ancestorsOf } = nestingOf(model);
  const componentOf = new Map<string, number>();
  for (const [i, members] of cyclicComponents(graph).entries()) {
    for (const name of members) componentOf.set(name, i);
  }
  const answered = new Set<string>();
  for (const [from, relations] of graph) {
    const component = componentOf.get(from);
    if (component === undefined) continue;
    for (const { to } of relations) {
      if (componentOf.get(to) !== component) continue;
      const sources = [from, ...ancestorsOf(from)];
      const targets = [to, ...ancestorsOf(to)];
      for (const [i, source] of sources.entries()) {
        for (const [j, target] of targets.entries()) {
          if (i + j > 0) answered.add(edgeKey(source, target));
        }
      }
    }
  }
  if (answered.size === 0) return graph;
  return new Map(
    [...graph].map(([from, relations]) => [
      from,
      relations.filter(
        (r) =>
          !hasBoundaryEnd(model, from, r.to) ||
          !answered.has(edgeKey(from, r.to)),
      ),
    ]),
  );
};

/** One step of a cycle, named the way the cycle is told. */
export interface CycleStep {
  readonly to: string;
  readonly relation: Relation;
}

/** A cycle that starts, and ends, at `start`. */
export interface NestedCycle {
  readonly start: string;
  readonly steps: readonly CycleStep[];
}

/**
 * Which relations may lie on a cycle across levels at all, so that the
 * search for one, a walk over the graph, runs only from those. Two nodes
 * per name: arriving at it leads to everything that may act for it, which
 * then leads to where its relations end. The real search is stricter.
 *
 * What depends on each other here is also one tangle: the number tells
 * which, whatever way the search finds through it.
 */
const tangles = (
  graph: Graph,
  inside: ReadonlyMap<string, readonly string[]>,
  ancestorsOf: (name: string) => readonly string[],
): {
  readonly of: (name: string) => number | undefined;
  readonly around: (from: string, to: string) => number | undefined;
} => {
  const acting = (name: string): string => `from ${name}`;
  const arriving = (name: string): string => `to ${name}`;
  const walk = new Map<string, DependencyEdge[]>();
  for (const [name, relations] of graph) {
    walk.set(
      acting(name),
      relations.map((r) => ({ to: arriving(r.to) })),
    );
    walk.set(
      arriving(name),
      [
        ...(inside.get(name) ?? []),
        ...ancestorsOf(name).filter((n) => graph.has(n)),
      ].map((n) => ({ to: acting(n) })),
    );
  }
  const componentOf = new Map<string, number>();
  for (const [i, members] of cyclicComponents(walk).entries()) {
    for (const member of members) componentOf.set(member, i);
  }
  const of = (name: string): number | undefined =>
    componentOf.get(acting(name));
  return {
    of,
    around: (from, to) => {
      const tangle = of(from);
      return tangle === componentOf.get(arriving(to)) ? tangle : undefined;
    },
  };
};

const MAX_SEARCH_STEPS = 100_000;

/**
 * Cycles closed inside a system or container: `api -> web` is written on
 * `api` itself, `web -> api.controller` ends at its component. No path
 * leads from the component back to `api`, yet the two depend on each
 * other. An end that names a system or container stands for everything
 * nested in it, and what is written on a parent may be done by any of its
 * elements, unless something inside details it. `reaches` reads relations
 * the same way, so `--fix` avoids the cycles reported here.
 * The shortest one of every tangle; `alsoNested` are those of tangles
 * with an ordinary cycle in them, which is reported already.
 */
const nestedCycles = (
  model: Model,
  graph: Graph,
  components: readonly (readonly string[])[],
): Pick<DependencyCycles, "nested" | "alsoNested"> => {
  const { ancestorsOf, isDetailed } = nestingOf(model);
  const undetailed = new Map(
    [...graph].map(([from, relations]) => [
      from,
      relations.filter((r) => !isDetailed(from, r)),
    ]),
  );
  const inside = new Map<string, string[]>();
  for (const name of graph.keys()) {
    for (const around of [name, ...ancestorsOf(name)]) {
      const list = inside.get(around);
      if (list) list.push(name);
      else inside.set(around, [name]);
    }
  }

  const tangle = tangles(graph, inside, ancestorsOf);
  // Tangles with a cycle that is already reported.
  const reported = new Set(components.flatMap(([name]) => tangle.of(name)));

  // Looking from every relation of a huge tangle takes too long: past
  // this many steps the shortest cycle so far will do.
  const budget = new Map<number, number>();

  /** Shortest way from `start` back to `goal`, or to a part of it, if it
   * takes fewer steps than `limit`. */
  const shortestPath = (
    start: string,
    goal: string,
    limit: number,
    spend: () => void,
  ): CycleStep[] | undefined => {
    const goalParents = ancestorsOf(goal);
    // Ending at a parent of `goal` closes the cycle too, but not at one
    // that holds `start` as well: both are simply parts of it.
    const common = new Set(
      goalParents.filter((n) => [start, ...ancestorsOf(start)].includes(n)),
    );
    const isGoal = (name: string): boolean =>
      name === goal ||
      ancestorsOf(name).includes(goal) ||
      (goalParents.includes(name) && !common.has(name));
    const via = new Map<
      string,
      { readonly at: string; readonly step: CycleStep }
    >();
    const arrived = new Set([start]);
    const depth = new Map([[start, 0]]);
    const left = new Set<string>();
    // for-of over a growing set visits what is added on the way.
    for (const at of arrived) {
      const steps = depth.get(at)! + 1;
      if (steps >= limit) return undefined;
      spend();
      const parents = ancestorsOf(at).filter(
        (n) => !goalParents.includes(n) && n !== goal,
      );
      for (const node of [...(inside.get(at) ?? []), ...parents]) {
        if (left.has(node)) continue;
        left.add(node);
        for (const relation of undetailed.get(node) ?? []) {
          const next = relation.to;
          if (isGoal(next)) {
            const path: CycleStep[] = [{ to: goal, relation }];
            for (let name = at; name !== start;) {
              const hop = via.get(name)!;
              path.unshift(hop.step);
              name = hop.at;
            }
            return path;
          }
          if (arrived.has(next)) continue;
          arrived.add(next);
          depth.set(next, steps);
          via.set(next, { at, step: { to: next, relation } });
        }
      }
    }
    return undefined;
  };

  const found = new Map<number, NestedCycle>();
  for (const [from, relations] of undetailed) {
    for (const relation of relations) {
      const { to } = relation;
      if (!hasBoundaryEnd(model, from, to)) continue;
      const around = tangle.around(from, to);
      if (around === undefined) continue;
      const best = found.get(around);
      const left = budget.get(around) ?? MAX_SEARCH_STEPS;
      if (best && left <= 0) continue;
      let spent = 0;
      const back = shortestPath(
        to,
        from,
        best ? best.steps.length - 1 : Infinity,
        () => spent++,
      );
      budget.set(around, left - spent);
      if (!back) continue;
      found.set(around, { start: from, steps: [{ to, relation }, ...back] });
    }
  }
  const isReported = ([around]: [number, NestedCycle]): boolean =>
    reported.has(around);
  return {
    nested: [...found].filter((f) => !isReported(f)).map(([, c]) => c),
    alsoNested: [...found].filter(isReported).map(([, c]) => c),
  };
};

/** Everything `acyclic` and `analyze` need to tell about cycles. */
export interface DependencyCycles {
  readonly graph: Graph;
  readonly components: readonly (readonly string[])[];
  readonly nested: readonly NestedCycle[];
  /** Not to be counted: seen as one of `components` already. */
  readonly alsoNested: readonly NestedCycle[];
}

/**
 * Cycles of a dependency graph whose nodes are elements and the systems
 * or containers around them. Every edge has to end at a node.
 */
export const dependencyCycles = (
  model: Model,
  full: Graph,
): DependencyCycles => {
  const hasBoundaries = [...full.keys()].some((n) => boundaryEnd(model, n));
  const graph = hasBoundaries ? withoutRepeats(model, full) : full;
  const components = cyclicComponents(graph);
  const nested = hasBoundaries
    ? nestedCycles(model, graph, components)
    : { nested: [], alsoNested: [] };
  return { graph, components, ...nested };
};
