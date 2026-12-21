import type { Model, Relation } from "../model";
import { allElements, boundaryEnd, getElement, nestingOf } from "../model";
import type { CycleStep } from "./lib/cycles";
import { dependencyCycles } from "./lib/cycles";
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

/**
 * Dependency edges between our own software. A system or container with
 * nested elements is a node too, for the relations written on it.
 */
const buildGraph = (
  model: Model,
  includeAsync: boolean,
): Map<string, readonly Relation[]> => {
  const graph = new Map<string, readonly Relation[]>();
  const nesting = nestingOf(model);
  const isOwn = (name: string): boolean => {
    const boundary = boundaryEnd(model, name);
    return boundary
      ? !nesting.isExternal(boundary)
      : isOwnSoftware(getElement(model, name));
  };
  const dependencies = (relations: readonly Relation[]): Relation[] =>
    relations.filter(
      (rel) => (includeAsync || !isAsyncRelation(rel)) && isOwn(rel.to),
    );
  for (const element of allElements(model)) {
    if (!isOwnSoftware(element)) continue;
    graph.set(element.name, dependencies(element.relations));
  }
  for (const { name } of Object.values(model.boundaries)) {
    const boundary = boundaryEnd(model, name);
    if (!boundary || !isOwn(name)) continue;
    graph.set(name, dependencies(boundary.relations ?? []));
  }
  return graph;
};

/**
 * Shortest cycle through `start` inside `members`, as the relations along
 * it — a BFS back to `start`, so the path is the tightest loop.
 */
const shortestCycle = (
  graph: ReadonlyMap<string, readonly Relation[]>,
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
        for (let at = node; at !== start;) {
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
    const { graph, components, nested } = dependencyCycles(
      model,
      buildGraph(model, options?.includeAsync ?? false),
    );

    const report = (
      start: string,
      steps: readonly CycleStep[],
      members: readonly string[],
    ): void => {
      const names = [start, ...steps.map((s) => s.to)];
      // The edges of the cycle itself, so the user / agent can jump along
      // the loop rather than guess which outgoing relation closes it.
      const related: RelatedLocation[] = steps
        .flatMap(({ to, relation }, i) =>
          relation.sourceLocation
            ? [
                {
                  sourceLocation: relation.sourceLocation,
                  message: `relation: ${names[i]} → ${to}`,
                },
              ]
            : [],
        )
        .slice(0, MAX_RELATED);
      // Members off the reported loop are still part of the tangle.
      const others = members.length > steps.length;
      const first = steps[0].relation.sourceLocation;
      violations.push({
        target: start,
        targetKind: boundaryEnd(model, start)
          ? ("boundary" as const)
          : ("element" as const),
        message:
          `participates in a dependency cycle: ${formatPath(names)}` +
          (others
            ? `; ${members.length} elements depend on each other: ${formatMembers(members)}`
            : ""),
        ...(first ? { sourceLocation: first } : {}),
        ...(related.length > 0 ? { relatedLocations: related } : {}),
      });
    };

    for (const members of components) {
      const cycle = shortestCycle(graph, members[0], new Set(members));
      report(
        members[0],
        cycle.map((relation) => ({ to: relation.to, relation })),
        members,
      );
    }
    for (const { start, steps } of nested) report(start, steps, []);

    return violations;
  },
};
