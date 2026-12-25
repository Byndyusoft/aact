import consola from "consola";

import type { Boundary, Element, Model, Relation } from "../../model";
import {
  allElements,
  boundaryEnd,
  getElement,
  isDatabaseElement,
  nestingOf,
} from "../../model";
import type { OtherRuleOptions } from "../types";
import {
  containerOf,
  isAcl,
  isAsyncRelation,
  isOwnSoftware,
  isQueueElement,
} from "./elementRoles";
import { namelessWarning } from "./fixText";

/**
 * Maps container name → boundary that contains it. Используется fix-функциями
 * для определения cross-boundary access patterns.
 */
export const buildElementBoundaryMap = (
  model: Model,
): Map<string, Boundary> => {
  const map = new Map<string, Boundary>();
  for (const boundary of Object.values(model.boundaries)) {
    for (const containerName of boundary.elementNames) {
      map.set(containerName, boundary);
    }
  }
  return map;
};

/**
 * Maps element name → its boundaries, innermost first, then each
 * enclosing boundary up to the root. Elements outside every boundary
 * are absent.
 */
export const buildBoundaryChains = (model: Model): Map<string, Boundary[]> => {
  const parentOf = new Map<string, Boundary>();
  for (const boundary of Object.values(model.boundaries)) {
    for (const child of boundary.boundaryNames) {
      if (child !== boundary.name) parentOf.set(child, boundary);
    }
  }
  const chains = new Map<string, Boundary[]>();
  for (const [name, innermost] of buildElementBoundaryMap(model)) {
    const chain: Boundary[] = [];
    for (
      let b: Boundary | undefined = innermost;
      b && !chain.includes(b);
      b = parentOf.get(b.name)
    ) {
      chain.push(b);
    }
    chains.set(name, chain);
  }
  return chains;
};

/**
 * Maps element name → the boundary that stands for its context: the
 * outermost enclosing boundary that is not an Enterprise boundary (an
 * enterprise groups several systems, so it is not one context). Two
 * elements in the same software system are in the same context even when
 * one of them sits in a nested boundary (`Shop { orders, Data { orders_db } }`).
 * Used by fixes to tell a same-context access (route through the repo)
 * from a cross-context one (route through the other context's API).
 */
export const buildElementContextMap = (model: Model): Map<string, Boundary> => {
  const map = new Map<string, Boundary>();
  for (const [name, chain] of buildBoundaryChains(model)) {
    const systems = chain.filter((b) => b.kind !== "Enterprise");
    map.set(name, systems.at(-1) ?? chain[0]);
  }
  return map;
};

/** Whether an element is a data-store owner (repo / relay) — by tag or by
 *  name, as the calling rule defines it. */
export type OwnerPredicate = (element: Element) => boolean;

/**
 * Находит "public API" container в boundary — predicate for redirect target.
 * Candidates are the elements `elementBoundaryMap` places in
 * `targetBoundary` (nested boundaries included with a context map).
 * Prefers containers с highest in-degree (incoming relations from outside).
 * Excludes people and external elements, data stores (DBs, queues), owners
 * (repos / relays, by the rule's own tag + name logic) and ACLs (as `acl` is
 * configured), which face an external system — none of them is an API another context should call instead of the
 * database. `isEligible` leaves out what a fix can't point at.
 */
export const findPublicApiCandidate = (
  targetBoundary: Boundary,
  isOwner: OwnerPredicate,
  model: Model,
  elementBoundaryMap: Map<string, Boundary>,
  isEligible: (element: Element) => boolean = () => true,
  otherRules: OtherRuleOptions = {},
): Element | undefined => {
  const candidates = [...elementBoundaryMap]
    .filter(([, boundary]) => boundary === targetBoundary)
    .map(([name]) => getElement(model, name))
    .filter((c): c is Element => c !== undefined)
    .filter(
      (c) =>
        isOwnSoftware(c) &&
        !isDatabaseElement(c) &&
        !isQueueElement(c) &&
        !containerOf(model, c)?.role &&
        !isOwner(c) &&
        !isAcl(c, otherRules.acl) &&
        isEligible(c),
    );

  // Stryker disable next-line ConditionalExpression
  if (candidates.length === 0) return undefined;
  // Stryker disable next-line ConditionalExpression
  if (candidates.length === 1) return candidates[0];

  const candidateNames = new Set(candidates.map((c) => c.name));
  // Stryker disable next-line ArrayDeclaration
  const inDegree = new Map<string, number>(candidates.map((c) => [c.name, 0]));

  for (const element of allElements(model)) {
    if (elementBoundaryMap.get(element.name) === targetBoundary) continue;
    for (const rel of element.relations) {
      if (candidateNames.has(rel.to)) {
        inDegree.set(rel.to, (inDegree.get(rel.to) ?? 0) + 1);
      }
    }
  }

  return candidates.toSorted(
    (a, b) => (inDegree.get(b.name) ?? 0) - (inDegree.get(a.name) ?? 0),
  )[0];
};

/**
 * Relations that fixes earlier in the same `--fix` run have already
 * decided to add, keyed by source element. Every redirect is checked
 * against the original model, so without this two redirects that are each
 * safe on their own can close a cycle together (Byndyusoft/aact#22).
 */
export type PlannedRelations = Map<string, Set<string>>;

export const createPlannedRelations = (): PlannedRelations => new Map();

/** Record `from → to` in a planned-relations map. */
export const planRelation = (
  planned: PlannedRelations,
  from: string,
  to: string,
): void => {
  const targets = planned.get(from) ?? new Set<string>();
  targets.add(to);
  planned.set(from, targets);
};

const isOwnNode = (model: Model, name: string): boolean => {
  const element = getElement(model, name);
  if (element) return isOwnSoftware(element);
  const boundary = boundaryEnd(model, name);
  return boundary !== undefined && !nestingOf(model).isExternal(boundary);
};

/**
 * Whether `from` can already reach `to` by following relations, planned
 * ones included and edges another fix in this run removes excluded. Used
 * to refuse a redirect that would close a dependency cycle: rewiring
 * `accessor → db` to `accessor → target` adds the edge accessor → target,
 * which is a cycle exactly when target already reaches accessor.
 *
 * Counts what `acyclic` counts: no people, no external systems (a provider's
 * webhook does not close a cycle), and `async` relations only when the rule
 * is set to `includeAsync`.
 */
export const reaches = (
  model: Model,
  from: string,
  to: string,
  planned: PlannedRelations,
  removed: PlannedRelations,
  includeAsync = false,
): boolean => {
  const counts = (rel: Relation): boolean =>
    includeAsync || !isAsyncRelation(rel);
  // Append-only queue, vertices marked when enqueued: linear in the
  // edges walked, no `shift()` re-indexing and no duplicate entries.
  const seen = new Set<string>([from]);
  const queue = [from];
  const visit = (next: string): void => {
    if (seen.has(next)) return;
    // People and external systems are not part of our dependency graph.
    if (next !== to && !isOwnNode(model, next)) return;
    seen.add(next);
    queue.push(next);
  };
  // A relation written on a system or container may start or end at any
  // element inside it (see `nestedCycles`): arriving at one of them means
  // whatever is written on the parent may follow, and the other way round.
  // Parents of `to` itself don't count, everything around is inside them.
  const nesting = nestingOf(model);
  const around = new Set(nesting.ancestorsOf(to));
  // for-of over a growing array visits what `visit` appends.
  for (const name of queue) {
    if (name === to) return true;
    const boundary = boundaryEnd(model, name);
    if (boundary && around.has(name)) return true;
    const gone = removed.get(name);
    const node = getElement(model, name) ?? boundary;
    for (const rel of node?.relations ?? []) {
      if (!gone?.has(rel.to) && counts(rel)) visit(rel.to);
    }
    for (const next of planned.get(name) ?? []) visit(next);
    for (const inner of boundary ? nesting.elementsIn(boundary) : []) {
      visit(inner.name);
    }
    for (const parent of nesting.ancestorsOf(name)) {
      if (around.has(parent)) break;
      for (const rel of model.boundaries[parent]?.relations ?? []) {
        if (!nesting.isDetailed(parent, rel) && counts(rel)) {
          visit(rel.to);
        }
      }
    }
  }
  return false;
};

/** The parent of `inner`, not of `to` as well, that has a relation of its
 *  own leading to `to`. An element placed next to `inner` is in it too. */
export const parentReaching = (
  model: Model,
  inner: string,
  to: string,
  planned: PlannedRelations,
  removed: PlannedRelations,
  includeAsync = false,
): string | undefined => {
  const nesting = nestingOf(model);
  const around = new Set(nesting.ancestorsOf(to));
  return nesting
    .ancestorsOf(inner)
    .find(
      (parent) =>
        !around.has(parent) &&
        model.boundaries[parent]?.relations?.some(
          (rel) =>
            !nesting.isDetailed(parent, rel) &&
            (includeAsync || !isAsyncRelation(rel)) &&
            isOwnNode(model, rel.to) &&
            reaches(model, rel.to, to, planned, removed, includeAsync),
        ),
    );
};

/**
 * Picks where to send `accessor` instead of `db`, or `undefined` when no
 * safe target exists (the caller then leaves the violation for a human).
 * Same boundary → the owner (repo); cross-boundary → the public API of the
 * DB's boundary. The caller records the target with `planRelation` once it
 * writes the redirect, so later ones in the same run see the new edge;
 * edges in `removed` (other fixes of this run delete them) don't count
 * towards a cycle.
 *
 * `owner` may be `undefined` when the DB's owner doesn't exist in the
 * model yet (a repo this run creates): only a cross-boundary redirect is
 * possible then.
 */
export const resolveRedirectTarget = (
  accessor: Element,
  db: Element,
  owner: Element | undefined,
  isOwner: OwnerPredicate,
  model: Model,
  elementBoundaryMap: Map<string, Boundary>,
  ruleName: string,
  planned: PlannedRelations,
  removed: PlannedRelations = new Map(),
  isEligible: (element: Element) => boolean = () => true,
  otherRules: OtherRuleOptions = {},
): Element | undefined => {
  const accessorBoundary = elementBoundaryMap.get(accessor.name);
  const dbBoundary = elementBoundaryMap.get(db.name);

  const isCrossBoundary =
    accessorBoundary !== undefined &&
    dbBoundary !== undefined &&
    accessorBoundary !== dbBoundary;

  const unlessCycle = (target: Element): Element | undefined => {
    if (!isEligible(target)) {
      consola.warn(`fix ${ruleName}: ${namelessWarning(target.label)}`);
      return undefined;
    }
    const isCycle = (routes: PlannedRelations): boolean =>
      reaches(
        model,
        target.name,
        accessor.name,
        routes,
        removed,
        otherRules.acyclic?.includeAsync,
      );
    if (!isCycle(planned)) return target;
    const why = isCycle(new Map())
      ? `"${target.name}" already reaches "${accessor.name}") — fix manually`
      : `another fix in this run already routes "${target.name}" towards "${accessor.name}") — re-run, or fix manually if it stays`;
    consola.warn(
      `fix ${ruleName}: routing "${accessor.name}" through "${target.name}" would create a dependency cycle (${why}`,
    );
    return undefined;
  };

  if (!isCrossBoundary) return owner ? unlessCycle(owner) : undefined;

  const publicApi = findPublicApiCandidate(
    dbBoundary,
    isOwner,
    model,
    elementBoundaryMap,
    isEligible,
    otherRules,
  );

  if (!publicApi) {
    consola.warn(
      `fix ${ruleName}: boundary "${dbBoundary.name}" has no public API — cannot auto-redirect "${accessor.name}" away from "${db.name}", fix manually`,
    );
    return undefined;
  }

  // The candidate may be the owner itself: an untagged service that owns
  // the DB inside its context (dbPerService infers it) is that context's
  // API, so a cross-context accessor calls it.
  return unlessCycle(publicApi);
};
