import type { Boundary, Model } from "../model";
import {
  allRelations,
  boundaryEnd,
  getBoundary,
  getElement,
  nestingOf,
} from "../model";
import type { RuleDefinition, Violation } from "./types";

/** Reserved options shape — `Record<string, never>` rejects unknown
 *  keys today; future fields land via a non-empty interface and a
 *  breaking-change note. */
export type CohesionOptions = Record<string, never>;

/**
 * Common Closure Principle: контейнеры одного boundary должны быть более
 * связаны между собой (cohesion) чем с внешними (coupling). Иначе
 * boundary плохо определён.
 *
 * Every boundary is measured over its *transitive* element set — its own
 * elements plus those of nested sub-boundaries at any depth:
 *   - cohesion = edges with both ends inside the set;
 *   - coupling = edges from inside the set to a non-external element
 *     outside it (external systems and dangling targets are ignored).
 * A relation that ends at a nested system or container counts too,
 * unless a relation between its elements details it. One written on the
 * boundary itself says nothing about its parts, so it is not measured
 * there: adding the first component to a container is not a violation.
 * An edge is a distinct (from, to) pair — duplicate relations count once
 * — and self-relations are ignored.
 * The cascade check compares a parent's *own-level* cohesion (edges
 * inside the parent that are not internal to a single child) with the
 * sum of its children's cohesion, over relations between elements only:
 * a child none of whose elements takes part in a relation is not
 * described yet and has no cohesion to compare with.
 */

const collectMembers = (
  model: Model,
  boundary: Boundary,
  into: Set<string>,
  visited: Set<string>,
): Set<string> => {
  if (visited.has(boundary.name)) return into;
  visited.add(boundary.name);
  // An element of the same name wins every relation written on that name.
  if (boundaryEnd(model, boundary.name)) into.add(boundary.name);
  for (const name of boundary.elementNames) into.add(name);
  for (const childName of boundary.boundaryNames) {
    const child = getBoundary(model, childName);
    if (child) collectMembers(model, child, into, visited);
  }
  return into;
};

interface BoundaryMetrics {
  readonly cohesion: number;
  readonly coupling: number;
  /** The part of `cohesion` whose both ends are elements, or containers
   * whose parts no relation names. */
  readonly detailed: number;
}

const measure = (
  model: Model,
  boundary: Boundary,
  isUndescribed: (b: Boundary) => boolean,
): BoundaryMetrics => {
  const nesting = nestingOf(model);
  // Element and boundary names: a nested boundary can have relations too.
  const members = collectMembers(model, boundary, new Set(), new Set());
  let cohesion = 0;
  let coupling = 0;
  let detailed = 0;
  // Nothing says how its parts take part: it is one thing, like an element.
  const isPoint = (name: string): boolean => {
    if (getElement(model, name)) return true;
    const b = getBoundary(model, name);
    return b !== undefined && isUndescribed(b);
  };
  for (const name of members) {
    const element = getElement(model, name);
    if (!element && name === boundary.name) continue;
    const node = element ?? getBoundary(model, name);
    if (!node?.relations) continue;
    const relations = node.relations.filter(
      (r) => !nesting.isDetailed(name, r),
    );
    // Distinct targets: two `Rel`s between the same pair (reads + writes)
    // are one connection, and a self-relation connects nothing.
    for (const to of new Set(relations.map((r) => r.to))) {
      if (to === name) continue;
      if (members.has(to)) {
        cohesion++;
        if (isPoint(name) && isPoint(to)) detailed++;
        continue;
      }
      const target = getElement(model, to);
      const inner = target ? undefined : getBoundary(model, to);
      if (
        (target && !target.external) ||
        (inner && !nesting.isExternal(inner))
      ) {
        coupling++;
      }
    }
  }
  return { cohesion, coupling, detailed };
};

export const cohesionRule: RuleDefinition<CohesionOptions> = {
  name: "cohesion",
  description:
    "Each boundary should be more cohesive than coupled; parent boundaries less cohesive than inner ones",
  rationale:
    "A boundary that has more cross-edges than internal edges is a fiction over a chatty graph — the grouping isn't a real cluster, just a wrapper around services that mostly talk outward. Cascade-decoupling (Safin) generalises this: each level should keep internal cohesion at least as high as its external coupling, and a parent boundary should be loosely coupled compared to its children. When the rule fires, the right response is usually to redraw the boundary along the actual call patterns, not to add edges.",
  examples: [
    {
      label: "bad",
      source: `System_Boundary(checkout, "Checkout") {
  Container(orders, "Orders")
  Container(billing, "Billing")
}
Container(notifications, "Notifications")
Rel(orders, notifications, "")
Rel(billing, notifications, "")`,
      note: "Two of `checkout`'s containers each call outward; zero internal edges → coupling > cohesion.",
    },
    {
      label: "good",
      source: `System_Boundary(checkout, "Checkout") {
  Container(orders, "Orders")
  Container(billing, "Billing")
}
Rel(orders, billing, "settles via")`,
      note: "Internal edge present; cohesion=1 ≥ coupling=0.",
    },
  ],

  check(model) {
    const violations: Violation[] = [];
    const connected = new Set(
      allRelations(model).flatMap((r) => [r.from.name, r.relation.to]),
    );
    // Its elements are listed but no relation names them: the source does
    // not say yet how they work together.
    const isUndescribed = (b: Boundary): boolean => {
      const parts = nestingOf(model).elementsIn(b);
      return parts.length > 0 && !parts.some((e) => connected.has(e.name));
    };

    const metrics = new Map<string, BoundaryMetrics>();
    const metricsOf = (b: Boundary): BoundaryMetrics => {
      let m = metrics.get(b.name);
      if (!m) {
        m = measure(model, b, isUndescribed);
        metrics.set(b.name, m);
      }
      return m;
    };

    for (const boundary of Object.values(model.boundaries)) {
      const { cohesion, coupling, detailed } = metricsOf(boundary);

      // Cohesion violations live on the boundary — anchor on its
      // declaration line.
      const loc = boundary.sourceLocation;

      // Strict: a boundary with nothing to measure (0/0) or a tie is fine.
      if (coupling > cohesion) {
        violations.push({
          target: boundary.name,
          targetKind: "boundary" as const,
          message: `coupling (${coupling}) > cohesion (${cohesion}) — more cross-boundary dependencies than internal connections`,
          ...(loc ? { sourceLocation: loc } : {}),
        });
      }

      const inner = boundary.boundaryNames
        .filter((n) => n !== boundary.name)
        .map((n) => getBoundary(model, n))
        .filter((b): b is Boundary => b !== undefined);
      if (inner.some((b) => !isUndescribed(b))) {
        const innerCohesionSum = inner.reduce(
          (sum, b) => sum + metricsOf(b).detailed,
          0,
        );
        // Own-level cohesion: edges inside the parent that no single
        // child already accounts for (child-to-child, parent's own
        // elements, and between the two).
        const ownCohesion = detailed - innerCohesionSum;
        if (ownCohesion > innerCohesionSum) {
          violations.push({
            target: boundary.name,
            targetKind: "boundary" as const,
            message: `parent cohesion (${ownCohesion}) > sum of inner cohesions (${innerCohesionSum}) — parent boundary should be less cohesive than its sub-boundaries`,
            ...(loc ? { sourceLocation: loc } : {}),
          });
        }
      }
    }

    return violations;
  },
};
