import type { Boundary, Element, Model, Relation } from "../../model";
import { boundaryEnd, nestingOf } from "../../model";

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
  /** Elements nested in it; empty for an element. */
  readonly inside: readonly Element[];
}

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
  return [
    ...Object.values(model.elements)
      .filter((e) => isOwnSoftware(e))
      .map(
        (e): Caller => ({
          name: e.name,
          label: e.label,
          tags: e.tags,
          targetKind: "element",
          relations: notDetailed(e.name, e.relations),
          inside: [],
        }),
      ),
    ...Object.values(model.boundaries)
      .filter(
        (b) =>
          b.relations !== undefined &&
          kinds.includes(b.kind) &&
          !nesting.isExternal(b),
      )
      .map(
        (b): Caller => ({
          name: b.name,
          label: b.label,
          tags: b.tags,
          targetKind: "boundary",
          relations: notDetailed(b.name, b.relations ?? []),
          inside: nesting.elementsIn(b),
        }),
      ),
  ];
};

/**
 * A foreign system a relation ends at: an external element (not a Person,
 * who is someone we talk to rather than a model to translate) or an
 * external system described with its containers.
 */
export const foreignTarget = (
  model: Model,
  relation: Relation,
): Element | Boundary | undefined => {
  const element = model.elements[relation.to];
  if (element) {
    return element.external && element.kind !== "Person" ? element : undefined;
  }
  const boundary = boundaryEnd(model, relation.to);
  return boundary && nestingOf(model).isExternal(boundary)
    ? boundary
    : undefined;
};
