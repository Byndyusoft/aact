import type { Model, Relation } from "../model";
import { allElements, getElement } from "../model";
import { isAsyncRelation, isOwnSoftware } from "./lib/elementRoles";
import type { RelatedLocation, RuleDefinition, Violation } from "./types";

/**
 * No options today. The shape is exported as `Record<string, never>`
 * (strict empty) so unknown keys in `aact.config.ts` surface as
 * compile errors instead of being silently accepted. When the rule
 * gains real options, this becomes an interface with optional
 * fields — that transition is breaking and goes in release notes.
 */
export type AcyclicOptions = Record<string, never>;

/**
 * Acyclic Dependencies Principle: dependency graph не должен иметь циклов.
 * The graph is our own software only: Persons and external elements are
 * left out (a user who receives an e-mail from an external system doesn't
 * close a loop between our services), and so are relations tagged `async`
 * — an asynchronous hop is how a cycle is meant to be broken. Dangling
 * refs (rel.to не в model.elements) are skipped; validateModel surface'ит
 * их отдельно.
 *
 * Violation anchoring: emit the first outgoing relation's
 * `sourceLocation`. On the C4 scale (V ≤ 300) it is the cycle edge
 * with high probability; the parser carries the relation's source
 * range so "click violation → jump to `Rel(...)` line" works without
 * any extra graph analysis.
 */
/** Outgoing synchronous relations of `name` to our own software. */
const dependencyEdges = (model: Model, name: string): readonly Relation[] => {
  const element = getElement(model, name);
  if (!isOwnSoftware(element)) return [];
  return element.relations.filter(
    (rel) => !isAsyncRelation(rel) && isOwnSoftware(getElement(model, rel.to)),
  );
};

export const acyclicRule: RuleDefinition<AcyclicOptions> = {
  name: "acyclic",
  description:
    "Dependency graph between our containers must be acyclic (no cycles); async relations and people / external systems don't count",
  rationale:
    "Cycles in the dependency graph are the load-bearing signal of a distributed monolith. Every node in a cycle now has to release together, can't be reasoned about in isolation, and reverses the direction of any layering attempt (Stable Dependencies, Hexagonal, Onion — all assume a DAG). Robert Martin's Acyclic Dependencies Principle: 'the dependency graph of packages or components must have no cycles.' Two services that need to know about each other should either be one container, or communicate asynchronously through an event store that breaks the cycle at compile time. Accordingly, relations tagged `async` (the same tag `aact analyze` reads) are not dependencies for this rule, and only our own software is in the graph: Persons and external systems are left out, so `customer → spa → api → email system → customer` is not a cycle.",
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

  check(model) {
    const violations: Violation[] = [];

    // Shortest cycle through `start`, as the relations along it: a BFS
    // from `start` back to itself, so the reported path is the tightest
    // loop, not whichever one a depth-first walk found first.
    const fromOf = new Map<Relation, string>();
    const shortestCycle = (start: string): Relation[] | undefined => {
      const via = new Map<string, Relation>();
      const queue: string[] = [start];
      for (let i = 0; i < queue.length; i++) {
        const node = queue[i];
        for (const rel of dependencyEdges(model, node)) {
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
      return undefined;
    };
    for (const element of allElements(model)) {
      if (!isOwnSoftware(element)) continue;
      const cycle = shortestCycle(element.name);
      if (!cycle) continue;
      const names = [element.name, ...cycle.map((r) => r.to)];
      // The edges of the cycle itself, so the user / agent can jump along
      // the loop rather than guess which outgoing relation closes it.
      const related: RelatedLocation[] = [];
      let from = element.name;
      for (const r of cycle) {
        if (r.sourceLocation) {
          related.push({
            sourceLocation: r.sourceLocation,
            message: `relation: ${from} → ${r.to}`,
          });
        }
        from = r.to;
      }
      violations.push({
        target: element.name,
        targetKind: "element" as const,
        message: `participates in a dependency cycle: ${names.join(" → ")}`,
        ...(cycle[0].sourceLocation
          ? { sourceLocation: cycle[0].sourceLocation }
          : {}),
        ...(related.length > 0 ? { relatedLocations: related } : {}),
      });
    }

    return violations;
  },
};
