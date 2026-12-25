import type { Boundary, Element, Model, Relation } from "../../model";
import { boundaryEnd, isDatabaseElement, nestingOf } from "../../model";
import type { AclOptions } from "../acl";
import { DEFAULT_ACL_NAME_PATTERNS, matchesAnyName } from "./namingPatterns";

/**
 * Role helpers shared by the rules: tag matching and "is this our own
 * software" checks.
 *
 * Tags are matched case-insensitively: `$tags="Repo"` and `tags "ACL"`
 * mean the same as their lowercase spelling.
 */

/** Whether `tags` contains `tag`, ignoring case. */
export const hasTag = (tags: readonly string[], tag: string): boolean => {
  const wanted = tag.toLowerCase();
  return tags.some((t) => t.toLowerCase() === wanted);
};

/** Whether `tags` contains any of `wanted`, ignoring case. */
export const hasAnyTag = (
  tags: readonly string[],
  wanted: readonly string[],
): boolean => wanted.some((w) => hasTag(tags, w));

/** Pick up explicit tag OR a name-convention match — covers legacy
 *  archives without explicit `acl` tags, agent-generated diagrams
 *  with naming conventions, and tagged-by-the-book modern projects. */
export const isAcl = (
  element: Pick<Element, "name" | "tags">,
  options: AclOptions | undefined,
): boolean =>
  hasTag(element.tags, options?.tag ?? "acl") ||
  matchesAnyName(
    element.name,
    options?.namePatterns ?? DEFAULT_ACL_NAME_PATTERNS,
  );

/**
 * A relation explicitly tagged `async` — the same tag `aact analyze`
 * reads to classify a relation as asynchronous.
 */
export const isAsyncRelation = (relation: Relation): boolean =>
  hasTag(relation.tags, "async");

/**
 * Our own software: not a Person and not an external element. People
 * and external systems take part in the diagram but are not services
 * the architecture rules govern.
 */
export const isOwnSoftware = (
  element: Element | undefined,
): element is Element =>
  element !== undefined && element.kind !== "Person" && !element.external;

/** A database of our own — not a Person's or an external system's store. */
export const isOwnDatabase = (
  element: Element | undefined,
): element is Element => isDatabaseElement(element) && isOwnSoftware(element);

export const isQueueElement = (element: Element): boolean =>
  element.kind === "ContainerQueue" || element.kind === "ComponentQueue";

/**
 * Whoever has outgoing relations: an element, or a system / container
 * that has nested elements and is therefore a `Boundary`.
 */
export interface Caller {
  readonly name: string;
  readonly label: string;
  readonly tags: readonly string[];
  readonly targetKind: "element" | "boundary";
  /** Relations to check. A relation already detailed by one between
   * nested elements is left out: it would be reported twice. */
  readonly relations: readonly Relation[];
  /** What is nested in it, containers with components included; empty for
   * an element. */
  readonly inside: readonly (Element | Boundary)[];
  /** The container a component is part of. */
  readonly container?: Boundary;
}

/**
 * The container a component is part of. Its role is the component's too:
 * what a repo or an ACL does is done by the components inside. Only for
 * components — `Container_Boundary` around containers is a grouping.
 */
export const containerOf = (
  model: Model,
  element: Element,
): Boundary | undefined => {
  if (!element.kind.startsWith("Component")) return undefined;
  for (const name of nestingOf(model).ancestorsOf(element.name)) {
    const boundary = model.boundaries[name];
    if (boundary?.kind === "Container") return boundary;
  }
  return undefined;
};

/** A store by itself, or drawn with what is inside it. */
export type Store = Element | Boundary;

/**
 * The database (or queue) a relation to `name` reaches. One drawn with its
 * tables is a boundary, and naming a table reaches the database all the
 * same. A component that is a database on its own stands for itself.
 */
export const storeBehind = (
  model: Model,
  name: string,
  role: NonNullable<Boundary["role"]>,
): Store | undefined => {
  const element = model.elements[name];
  const around = element?.kind.startsWith("Component")
    ? nestingOf(model).ancestorsOf(name)
    : [];
  const boundary = element
    ? around.map((n) => model.boundaries[n]).find((b) => b?.role === role)
    : boundaryEnd(model, name);
  if (boundary?.role === role) return boundary;
  if (!element) return undefined;
  const isStore =
    role === "database" ? isDatabaseElement(element) : isQueueElement(element);
  return isStore ? element : undefined;
};

/** The same, when the database is ours: an external system's store is not
 * ours to put behind a repo. */
export const ownDatabaseBehind = (
  model: Model,
  name: string,
): Store | undefined => {
  const store = storeBehind(model, name, "database");
  if (!store) return undefined;
  const isOwn =
    "elementNames" in store
      ? !nestingOf(model).isExternal(store)
      : isOwnSoftware(store);
  return isOwn ? store : undefined;
};

/**
 * Our own callers: every element that is our software, then our own
 * boundaries of `kinds`. Without the latter, giving a container its first
 * component would hide the violations it has.
 */
export const ownCallers = (
  model: Model,
  kinds: readonly Boundary["kind"][],
): Caller[] => {
  const nesting = nestingOf(model);
  const notDetailed = (from: string, relations: readonly Relation[]) =>
    relations.filter((r) => !nesting.isDetailed(from, r));
  const boundariesIn = new Map<string, Boundary[]>();
  for (const nested of Object.values(model.boundaries)) {
    for (const around of nesting.ancestorsOf(nested.name)) {
      const list = boundariesIn.get(around);
      if (list) list.push(nested);
      else boundariesIn.set(around, [nested]);
    }
  }
  return [
    ...Object.values(model.elements)
      .filter((e) => isOwnSoftware(e))
      .map((e): Caller => ({
        name: e.name,
        label: e.label,
        tags: e.tags,
        targetKind: "element",
        relations: notDetailed(e.name, e.relations),
        inside: [],
        container: containerOf(model, e),
      })),
    ...Object.values(model.boundaries)
      .filter(
        (b) =>
          b.relations !== undefined &&
          kinds.includes(b.kind) &&
          !nesting.isExternal(b),
      )
      .map((b): Caller => ({
        name: b.name,
        label: b.label,
        tags: b.tags,
        targetKind: "boundary",
        relations: notDetailed(b.name, b.relations ?? []),
        inside: [...nesting.elementsIn(b), ...(boundariesIn.get(b.name) ?? [])],
      })),
  ];
};

/** Systems and containers: what a rule about services is about, whether
 * or not the nested elements are described. */
export const SERVICE_KINDS: readonly Boundary["kind"][] = [
  "System",
  "Container",
];

/** Whether a relation ends at our own software: an element, or a system
 * or container with nested elements. */
export const isOwnTarget = (model: Model, name: string): boolean => {
  const element = model.elements[name];
  if (element) return isOwnSoftware(element);
  const boundary = boundaryEnd(model, name);
  return (
    boundary !== undefined &&
    SERVICE_KINDS.includes(boundary.kind) &&
    !nestingOf(model).isExternal(boundary)
  );
};

/**
 * A foreign system a relation ends at: an external element (not a Person,
 * who is someone we talk to rather than a model to translate) or an
 * external system described with its containers.
 */
export const foreignTarget = (
  model: Model,
  relation: Relation,
): Store | undefined => {
  const element = model.elements[relation.to];
  if (element) {
    return element.external && element.kind !== "Person" ? element : undefined;
  }
  const boundary = boundaryEnd(model, relation.to);
  return boundary && nestingOf(model).isExternal(boundary)
    ? boundary
    : undefined;
};
