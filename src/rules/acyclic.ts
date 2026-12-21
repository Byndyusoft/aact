import type { Model, Relation } from "../model";
import { allElements, getElement } from "../model";
import { isAsyncRelation, isOwnSoftware } from "./lib/elementRoles";
import type { RelatedLocation, RuleDefinition, Violation } from "./types";

export interface AcyclicOptions {
  /**
   * Count relations tagged `async` as dependencies too. Catches services
   * that ping-pong events at each other. With a broker drawn as a node
   * and delivery drawn as `broker → consumer`, services that both publish
   * to it and consume from it are on a cycle through the broker.
   * Default `false`.
   */
  readonly includeAsync?: boolean;
}

/**
 * Acyclic Dependencies Principle: dependency graph не должен иметь циклов.
 * The graph is our own software only: Persons and external elements are
 * left out (a user who receives an e-mail from an external system doesn't
 * close a loop between our services), and so are relations tagged `async`
 * — an asynchronous hop is how a cycle is meant to be broken — unless
 * `includeAsync` is set. Dangling refs (rel.to не в model.elements) are skipped; validateModel surface'ит
 * их отдельно.
 *
 * One violation per strongly connected component (Tarjan, iterative), not
 * per element: a ring of N services is one problem, and reporting it N
 * times with the full path each time is O(N²) output. The violation sits
 * on the component's first element in model order, names the shortest
 * cycle through it (a BFS confined to the component) and lists the other
 * members. Long paths and member lists are shortened.
 */

/** Cycle paths longer than this many elements are shortened in messages. */
const MAX_PATH_SHOWN = 8;
/** Members listed by name before "…". */
const MAX_MEMBERS_SHOWN = 10;
/** Cycle edges reported as related locations. */
const MAX_RELATED = 25;

/** Dependency edges between our own software. */
const buildGraph = (
  model: Model,
  includeAsync: boolean,
): Map<string, readonly Relation[]> => {
  const graph = new Map<string, readonly Relation[]>();
  for (const element of allElements(model)) {
    if (!isOwnSoftware(element)) continue;
    graph.set(
      element.name,
      element.relations.filter(
        (rel) =>
          (includeAsync || !isAsyncRelation(rel)) &&
          isOwnSoftware(getElement(model, rel.to)),
      ),
    );
  }
  return graph;
};

/**
 * Strongly connected components with a cycle in them (more than one
 * member, or a self-relation), members in graph order, components by
 * their first member. Iterative Tarjan.
 */
const cyclicComponents = (
  graph: Map<string, readonly Relation[]>,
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

/**
 * Shortest cycle through `start` inside `members`, as the relations along
 * it — a BFS back to `start`, so the path is the tightest loop.
 */
const shortestCycle = (
  graph: Map<string, readonly Relation[]>,
  start: string,
  members: ReadonlySet<string>,
): Relation[] => {
  const via = new Map<string, Relation>();
  const fromOf = new Map<Relation, string>();
  const queue: string[] = [start];
  for (let i = 0; i < queue.length; i++) {
    const node = queue[i];
    for (const rel of graph.get(node)!) {
      if (!members.has(rel.to)) continue;
      if (rel.to === start) {
        const path = [rel];
        for (let at = node; at !== start; ) {
          const step = via.get(at)!;
          path.unshift(step);
          at = fromOf.get(step)!;
        }
        return path;
      }
      if (via.has(rel.to)) continue;
      via.set(rel.to, rel);
      fromOf.set(rel, node);
      queue.push(rel.to);
    }
  }
  // Unreachable: every member of a cyclic component lies on a cycle.
  /* v8 ignore next */
  return [];
};

/** `a → b → c → … (N elements) → y → a` for long paths. */
const formatPath = (names: readonly string[]): string => {
  const elements = names.length - 1;
  if (elements <= MAX_PATH_SHOWN) return names.join(" → ");
  return [
    ...names.slice(0, 3),
    `… (${elements} elements)`,
    ...names.slice(-2),
  ].join(" → ");
};

const formatMembers = (members: readonly string[]): string =>
  members.length <= MAX_MEMBERS_SHOWN
    ? members.join(", ")
    : `${members.slice(0, MAX_MEMBERS_SHOWN).join(", ")}, … (${members.length - MAX_MEMBERS_SHOWN} more)`;

export const acyclicRule: RuleDefinition<AcyclicOptions> = {
  name: "acyclic",
  description:
    "Dependency graph between our containers must be acyclic (no cycles); async relations and people / external systems don't count",
  rationale:
    "Cycles in the dependency graph are the load-bearing signal of a distributed monolith. Every node in a cycle now has to release together, can't be reasoned about in isolation, and reverses the direction of any layering attempt (Stable Dependencies, Hexagonal, Onion — all assume a DAG). Robert Martin's Acyclic Dependencies Principle: 'the dependency graph of packages or components must have no cycles.' Two services that need to know about each other should either be one container, or communicate asynchronously through an event store that breaks the cycle at compile time. Accordingly, relations tagged `async` (the same tag `aact analyze` reads) are not dependencies for this rule unless `includeAsync: true` is set (to catch services that ping-pong events at each other), and only our own software is in the graph: Persons and external systems are left out, so `customer → spa → api → email system → customer` is not a cycle. Each tangle of mutually dependent elements (a strongly connected component) is reported once, on its first element, with the shortest cycle through it and the other members.",
  examples: [
    {
      label: "bad",
      source: `Container(a, "Service A")
Container(b, "Service B")
Rel(a, b, "calls")
Rel(b, a, "calls back")`,
      note: "`a` and `b` form a 2-cycle — distributed-monolith smell.",
    },
    {
      label: "good",
      source: `Container(a, "Service A")
Container(b, "Service B")
ContainerQueue(events, "Domain Events")
Rel(a, b, "calls")
Rel(b, events, "publishes", $tags="async")
Rel(a, events, "subscribes", $tags="async")`,
      note: "Reverse direction goes through an async event channel — DAG preserved.",
    },
  ],

  check(model, options) {
    const violations: Violation[] = [];
    const graph = buildGraph(model, options?.includeAsync ?? false);

    for (const members of cyclicComponents(graph)) {
      const start = members[0];
      const cycle = shortestCycle(graph, start, new Set(members));
      const names = [start, ...cycle.map((r) => r.to)];
      // The edges of the cycle itself, so the user / agent can jump along
      // the loop rather than guess which outgoing relation closes it.
      const related: RelatedLocation[] = [];
      let from = start;
      for (const r of cycle) {
        if (r.sourceLocation && related.length < MAX_RELATED) {
          related.push({
            sourceLocation: r.sourceLocation,
            message: `relation: ${from} → ${r.to}`,
          });
        }
        from = r.to;
      }
      // Members off the reported loop are still part of the tangle.
      const others = members.length > cycle.length;
      violations.push({
        target: start,
        targetKind: "element" as const,
        message:
          `participates in a dependency cycle: ${formatPath(names)}` +
          (others
            ? `; ${members.length} elements depend on each other: ${formatMembers(members)}`
            : ""),
        ...(cycle[0].sourceLocation
          ? { sourceLocation: cycle[0].sourceLocation }
          : {}),
        ...(related.length > 0 ? { relatedLocations: related } : {}),
      });
    }

    return violations;
  },
};
