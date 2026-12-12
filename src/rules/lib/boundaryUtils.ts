import consola from "consola";

import type { Boundary, Element, Model } from "../../model";
import { allElements, getElement, isDatabaseElement } from "../../model";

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
 * Находит "public API" container в boundary — predicate for redirect target.
 * Prefers containers с highest in-degree (incoming relations from outside).
 * Excludes DBs и repo-tagged containers (они internal).
 */
export const findPublicApiCandidate = (
  targetBoundary: Boundary,
  ownerTags: readonly string[],
  model: Model,
  elementBoundaryMap: Map<string, Boundary>,
): Element | undefined => {
  const candidates = targetBoundary.elementNames
    .map((name) => getElement(model, name))
    .filter((c): c is Element => c !== undefined)
    .filter(
      (c) =>
        !isDatabaseElement(c) && !ownerTags.some((t) => c.tags.includes(t)),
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

/**
 * Whether `from` can already reach `to` by following relations, planned
 * ones included. Used to refuse a redirect that would close a dependency
 * cycle: rewiring `accessor → db` to `accessor → target` adds the edge
 * accessor → target, which is a cycle exactly when target already reaches
 * accessor.
 */
const reaches = (
  model: Model,
  from: string,
  to: string,
  planned: PlannedRelations,
): boolean => {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (name === to) return true;
    if (seen.has(name)) continue;
    seen.add(name);
    for (const rel of getElement(model, name)?.relations ?? []) {
      queue.push(rel.to);
    }
    queue.push(...(planned.get(name) ?? []));
  }
  return false;
};

/**
 * Picks where to send `accessor` instead of `db`, or `undefined` when no
 * safe target exists (the caller then leaves the violation for a human).
 * Same boundary → the owner (repo); cross-boundary → the public API of the
 * DB's boundary. A returned target is recorded in `planned`, so later
 * redirects in the same run see the new edge.
 */
export const resolveRedirectTarget = (
  accessor: Element,
  db: Element,
  owner: Element,
  ownerTags: readonly string[],
  model: Model,
  elementBoundaryMap: Map<string, Boundary>,
  ruleName: string,
  planned: PlannedRelations,
): Element | undefined => {
  const accessorBoundary = elementBoundaryMap.get(accessor.name);
  const dbBoundary = elementBoundaryMap.get(db.name);

  const isCrossBoundary =
    accessorBoundary !== undefined &&
    dbBoundary !== undefined &&
    accessorBoundary !== dbBoundary;

  const unlessCycle = (target: Element): Element | undefined => {
    if (!reaches(model, target.name, accessor.name, planned)) {
      const targets = planned.get(accessor.name) ?? new Set<string>();
      targets.add(target.name);
      planned.set(accessor.name, targets);
      return target;
    }
    const why = reaches(model, target.name, accessor.name, new Map())
      ? `"${target.name}" already reaches "${accessor.name}"`
      : `another fix in this run already routes "${target.name}" towards "${accessor.name}"`;
    consola.warn(
      `fix ${ruleName}: routing "${accessor.name}" through "${target.name}" would create a dependency cycle (${why}) — fix manually`,
    );
    return undefined;
  };

  if (!isCrossBoundary) return unlessCycle(owner);

  const publicApi = findPublicApiCandidate(
    dbBoundary,
    ownerTags,
    model,
    elementBoundaryMap,
  );

  if (!publicApi) {
    consola.warn(
      `fix ${ruleName}: boundary "${dbBoundary.name}" has no public API — cannot auto-redirect "${accessor.name}" away from "${db.name}", fix manually`,
    );
    return undefined;
  }

  if (publicApi === owner) {
    consola.warn(
      `fix ${ruleName}: the only public API candidate in "${dbBoundary.name}" is the repo owner — cross-boundary access from "${accessor.name}" requires manual review`,
    );
    return undefined;
  }

  return unlessCycle(publicApi);
};
