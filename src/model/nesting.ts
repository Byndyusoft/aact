import type { Boundary, Element, Model, Relation } from "./types";

/**
 * Relations whose end has nested elements — `customer -> shop` where
 * `shop` has containers. Such an end is a `Boundary`, so the relation
 * says that *something inside* takes part without saying what.
 *
 * An author may write the same dependency on both levels
 * (`shop -> crm` and `shop.api -> crm.web`). The first is then
 * **detailed** by the second: it is the same dependency seen from
 * further away, and checks count it once, on the lower level.
 */
export interface Nesting {
  /** Boundaries around `name`, innermost first. */
  readonly ancestorsOf: (name: string) => readonly string[];
  /** Whether a relation nested inside the ends of this one says the same
   * more precisely. Always false between two elements. */
  readonly isDetailed: (from: string, relation: Relation) => boolean;
  /** A foreign system or container: everything inside is external. */
  readonly isExternal: (boundary: Boundary) => boolean;
  /** Elements at any depth inside the boundary. */
  readonly elementsIn: (boundary: Boundary) => readonly Element[];
}

const pairKey = (from: string, to: string): string =>
  JSON.stringify([from, to]);

/** Name → the boundary that lists it. Self-nesting is ignored. */
export const buildParentIndex = (
  boundaries: Iterable<Boundary>,
): ReadonlyMap<string, string> => {
  const parents = new Map<string, string>();
  for (const b of boundaries) {
    for (const child of [...b.elementNames, ...b.boundaryNames]) {
      if (child !== b.name) parents.set(child, b.name);
    }
  }
  return parents;
};

/** Ancestors of `name`, innermost first; safe on cyclic nesting. */
export const ancestorsIn = (
  parents: ReadonlyMap<string, string>,
  name: string,
): readonly string[] => {
  const out: string[] = [];
  for (
    let current = parents.get(name);
    current !== undefined && current !== name && !out.includes(current);
    current = parents.get(current)
  ) {
    out.push(current);
  }
  return out;
};

/** The boundary a relation end names; an element of that name wins. */
export const boundaryEnd = (
  model: Model,
  name: string,
): Boundary | undefined =>
  name in model.elements ? undefined : model.boundaries[name];

/** A relation together with the element or boundary it starts at. */
export interface SourcedRelation {
  readonly from: Element | Boundary;
  readonly relation: Relation;
}

/** Every relation in the model, those of boundaries last. */
export const allRelations = (model: Model): SourcedRelation[] =>
  [
    ...Object.values(model.elements),
    ...Object.values(model.boundaries),
  ].flatMap((from) =>
    (from.relations ?? []).map((relation) => ({ from, relation })),
  );

const build = (model: Model): Nesting => {
  const parents = buildParentIndex(Object.values(model.boundaries));
  const chains = new Map<string, readonly string[]>();
  const ancestorsOf = (name: string): readonly string[] => {
    let chain = chains.get(name);
    if (!chain) {
      chain = ancestorsIn(parents, name);
      chains.set(name, chain);
    }
    return chain;
  };

  // Every pair of ends that some relation strictly inside them connects.
  const detailed = new Set<string>();
  // Two relations may each tell one end: `crm -> db.table` next to
  // `job -> db`, where `job` is in `crm`. That is one dependency, and the
  // one that names the caller stays.
  const callerNamed = new Set<string>();
  const targetNamed = new Set<string>();
  const containerAround = (name: string): string => {
    const kind = (model.elements[name] ?? model.boundaries[name])?.kind;
    if (!kind?.startsWith("Component")) return name;
    return (
      ancestorsOf(name).find(
        (n) => model.boundaries[n]?.kind === "Container",
      ) ?? name
    );
  };
  const hasBoundaryEnds = Object.values(model.boundaries).some(
    (b) => (b.relations?.length ?? 0) > 0,
  );
  const relations = allRelations(model);
  if (
    hasBoundaryEnds ||
    relations.some((r) => boundaryEnd(model, r.relation.to))
  ) {
    for (const { from, relation } of relations) {
      const sources = [from.name, ...ancestorsOf(from.name)];
      const targets = [relation.to, ...ancestorsOf(relation.to)];
      for (const [i, source] of sources.entries()) {
        for (const [j, target] of targets.entries()) {
          if (i + j > 0) detailed.add(pairKey(source, target));
        }
      }
      if (boundaryEnd(model, relation.to)?.kind === "Container") {
        for (const source of ancestorsOf(from.name)) {
          callerNamed.add(pairKey(source, relation.to));
        }
      }
      if (boundaryEnd(model, from.name)?.kind === "Container") {
        for (const target of ancestorsOf(containerAround(relation.to))) {
          targetNamed.add(pairKey(from.name, target));
        }
      }
    }
  }

  const contents = new Map<string, readonly Element[]>();
  const elementsIn = (boundary: Boundary): readonly Element[] => {
    const known = contents.get(boundary.name);
    if (known) return known;
    contents.set(boundary.name, []); // guards cyclic nesting
    const found = [
      ...boundary.elementNames.flatMap((n) => model.elements[n] ?? []),
      ...boundary.boundaryNames.flatMap((n) => {
        const child = model.boundaries[n];
        return child ? elementsIn(child) : [];
      }),
    ];
    contents.set(boundary.name, found);
    return found;
  };

  return {
    ancestorsOf,
    isDetailed: (from, { to }) => {
      if (!boundaryEnd(model, from) && !boundaryEnd(model, to)) return false;
      if (detailed.has(pairKey(from, to))) return true;
      const source = containerAround(from);
      const target = containerAround(to);
      return (
        (target !== to && callerNamed.has(pairKey(from, target))) ||
        (source !== from && targetNamed.has(pairKey(source, to)))
      );
    },
    isExternal: (boundary) => {
      const inside = elementsIn(boundary);
      return inside.length > 0 && inside.every((e) => e.external);
    },
    elementsIn,
  };
};

const cache = new WeakMap<Model, Nesting>();

/** Nesting facts about a model, computed once per model: changes made to
 *  it later are not seen, so build a new model instead. */
export const nestingOf = (model: Model): Nesting => {
  let nesting = cache.get(model);
  if (!nesting) {
    nesting = build(model);
    cache.set(model, nesting);
  }
  return nesting;
};
