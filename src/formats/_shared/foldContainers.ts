import type { Boundary, Element, Model, Relation } from "../../model";
import { getBoundary, getElement } from "../../model";

/**
 * A container described with what is inside it is a `Boundary` in the
 * model, yet it runs as one thing: one workload in Kubernetes, one service
 * in Compose. Generators of what is deployed fold it back.
 */

export const isDeployable = (e: Element): boolean =>
  !e.external &&
  (e.kind === "Container" ||
    e.kind === "ContainerDb" ||
    e.kind === "ContainerQueue");

const isComponent = (e: Element): boolean =>
  e.kind === "Component" ||
  e.kind === "ComponentDb" ||
  e.kind === "ComponentQueue";

/**
 * Container boundaries that are deployed as a workload: they hold
 * components (directly or through nested non-container boundaries) and
 * no deployable element of their own. Returns component → owner.
 */
const findFolded = (
  model: Model,
): { folded: Set<string>; ownerOf: Map<string, string> } => {
  const folded = new Set<string>();
  const ownerOf = new Map<string, string>();
  const componentsUnder = (b: Boundary): string[] => [
    ...b.elementNames.filter((n) => {
      const e = getElement(model, n);
      return e !== undefined && isComponent(e);
    }),
    ...b.boundaryNames.flatMap((n) => {
      const child = getBoundary(model, n);
      return child && child.kind !== "Container" ? componentsUnder(child) : [];
    }),
  ];
  for (const b of Object.values(model.boundaries)) {
    if (b.kind !== "Container") continue;
    const ownWorkloads = b.elementNames.some((n) => {
      const e = getElement(model, n);
      return e !== undefined && isDeployable(e);
    });
    const components = componentsUnder(b);
    if (ownWorkloads || components.length === 0) continue;
    folded.add(b.name);
    for (const c of components) ownerOf.set(c, b.name);
  }
  return { folded, ownerOf };
};

const ROLE_KINDS = {
  database: "ContainerDb",
  queue: "ContainerQueue",
  service: "Container",
} as const;

export interface FoldedContainers {
  /** Names of the boundaries that became workloads. */
  readonly folded: ReadonlySet<string>;
  /** Component name → the folded boundary that deploys it. */
  readonly ownerOf: ReadonlyMap<string, string>;
  /** The folded boundaries as elements, with their components' relations. */
  readonly workloads: readonly Element[];
  /** Relations of `from` with components replaced by what deploys them. */
  readonly retarget: (
    from: string,
    relations: readonly Relation[],
  ) => readonly Relation[];
}

export const foldContainers = (model: Model): FoldedContainers => {
  const { folded, ownerOf } = findFolded(model);

  const lifted = new Map<string, Relation[]>();
  for (const name of folded) {
    lifted.set(name, [...(model.boundaries[name].relations ?? [])]);
  }
  for (const e of Object.values(model.elements)) {
    const owner = ownerOf.get(e.name);
    if (owner !== undefined) lifted.get(owner)!.push(...e.relations);
  }
  const retarget: FoldedContainers["retarget"] = (from, relations) =>
    relations
      .map((r) => ({ ...r, to: ownerOf.get(r.to) ?? r.to }))
      .filter((r) => r.to !== from);

  const workloads = [...folded].map((name): Element => {
    const b = model.boundaries[name];
    return {
      name,
      label: b.label,
      kind: ROLE_KINDS[b.role ?? "service"],
      external: false,
      ...(b.technology ? { technology: b.technology } : {}),
      description: b.description ?? "",
      tags: b.tags,
      relations: retarget(name, lifted.get(name)!),
      ...(b.link ? { link: b.link } : {}),
    };
  });
  return { folded, ownerOf, workloads, retarget };
};
