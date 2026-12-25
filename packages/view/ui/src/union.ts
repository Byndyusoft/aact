import type {
  Boundary,
  DiffChange,
  Element,
  Model,
  Relation,
} from "./types.ts";

/**
 * The current model plus what the diff says was removed, so removed
 * elements, boundaries and relationships can be drawn where they used
 * to be. A removed item goes back under its baseline parent when that
 * parent is still drawn, otherwise to the top level. Everything that
 * exists in the current model keeps its current place.
 */
export const unionModel = (
  current: Model,
  baseline: Model,
  changes: readonly DiffChange[],
): Model => {
  const removedElements = new Set<string>();
  const removedBoundaries = new Set<string>();
  const removedRelations: { from: string; to: string }[] = [];
  for (const c of changes) {
    if (c.action !== "removed") continue;
    if (c.entity === "element") removedElements.add(c.name);
    else if (c.entity === "boundary") removedBoundaries.add(c.name);
    else if (c.entity === "relation")
      removedRelations.push({ from: c.from, to: c.to });
  }
  if (
    !removedElements.size &&
    !removedBoundaries.size &&
    !removedRelations.length
  )
    return current;

  const baselineParent = new Map<string, string>();
  for (const b of Object.values(baseline.boundaries)) {
    for (const c of b.boundaryNames) baselineParent.set(c, b.name);
    for (const e of b.elementNames) baselineParent.set(e, b.name);
  }

  const elements: Record<string, Element> = { ...current.elements };
  const boundaries: Record<string, Boundary> = { ...current.boundaries };
  const rootBoundaryNames = [...current.rootBoundaryNames];

  for (const name of removedBoundaries) {
    const b = baseline.boundaries[name];
    if (!b || boundaries[name]) continue;
    boundaries[name] = {
      ...b,
      elementNames: [],
      boundaryNames: [],
      relations: [],
    };
  }
  for (const name of removedElements) {
    const e = baseline.elements[name];
    if (!e || elements[name]) continue;
    elements[name] = { ...e, relations: [] };
  }

  const place = (name: string, kind: "element" | "boundary"): void => {
    const parentName = baselineParent.get(name);
    const parent = parentName ? boundaries[parentName] : undefined;
    if (!parent) {
      if (kind === "boundary") rootBoundaryNames.push(name);
      return;
    }
    boundaries[parent.name] =
      kind === "element"
        ? { ...parent, elementNames: [...parent.elementNames, name] }
        : { ...parent, boundaryNames: [...parent.boundaryNames, name] };
  };
  for (const name of removedBoundaries) {
    if (!current.boundaries[name] && boundaries[name]) place(name, "boundary");
  }
  for (const name of removedElements) {
    if (!current.elements[name] && elements[name]) place(name, "element");
  }

  // Outgoing relations of removed elements, then removed relations
  // between elements that still exist.
  const addRelation = (from: string, rel: Relation): void => {
    const source = elements[from] ?? boundaries[from];
    if (!source || !(elements[rel.to] ?? boundaries[rel.to])) return;
    if (source.relations?.some((r) => r.to === rel.to)) return;
    const relations = [...(source.relations ?? []), rel];
    if (elements[from]) elements[from] = { ...elements[from], relations };
    else boundaries[from] = { ...boundaries[from]!, relations };
  };
  const removedNodes = new Set([...removedElements, ...removedBoundaries]);
  const before = { ...baseline.boundaries, ...baseline.elements };
  for (const name of removedNodes) {
    for (const rel of before[name]?.relations ?? []) {
      addRelation(name, rel);
    }
  }
  for (const { from, to } of removedRelations) {
    const rel = before[from]?.relations?.find((r) => r.to === to);
    if (rel) addRelation(from, rel);
  }
  // Relations from current elements to removed ones.
  for (const name of removedNodes) {
    for (const [from, e] of Object.entries(before)) {
      if (removedNodes.has(from)) continue;
      const rel = e.relations?.find((r) => r.to === name);
      if (rel) addRelation(from, rel);
    }
  }

  return { ...current, elements, boundaries, rootBoundaryNames };
};
