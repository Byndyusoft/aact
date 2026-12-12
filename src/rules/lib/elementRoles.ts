import type { Element, Relation } from "../../model";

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
