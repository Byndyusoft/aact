import { asMap, asString, stringMap } from "./json";
import type { Resource } from "./resource";
import { groupVersionOf, idsOf, metadataOf } from "./resource";

const ABSENT = /^!\s*([\w./-]+)$/u;
const COMPARISON = /^([\w./-]+)\s*(==|=|!=)\s*([\w.-]*)$/u;
const MEMBERSHIP = /^([\w./-]+)\s+(in|notin)\s*\(([^)]*)\)$/u;

/** One requirement of a Kubernetes label selector. */
const meets = (
  labels: Readonly<Record<string, string>>,
  requirement: string,
): boolean => {
  const text = requirement.trim();
  const absent = ABSENT.exec(text);
  if (absent) return !Object.hasOwn(labels, absent[1]);
  const comparison = COMPARISON.exec(text);
  if (comparison) {
    const [, key, operator, value] = comparison;
    return (labels[key] === value) === (operator !== "!=");
  }
  const membership = MEMBERSHIP.exec(text);
  if (membership) {
    const [, key, operator, set] = membership;
    const options = set.split(",").map((option) => option.trim());
    return options.includes(labels[key]) === (operator === "in");
  }
  return Object.hasOwn(labels, text);
};

/** Split at commas outside parentheses. */
const requirementsOf = (selector: string): readonly string[] =>
  selector.match(/(?:\([^)]*\)|[^,(])+/gu) ?? [];

/** `a=b,c in (d, e),!f` against a set of labels. */
export const matchesLabels = (labels: unknown, selector: unknown): boolean => {
  const text = asString(selector)?.trim();
  if (!text) return true;
  const known = stringMap(labels);
  return requirementsOf(text).every((part) => meets(known, part));
};

/** Target fields are regular expressions for the whole value. */
const matchesPattern = (
  pattern: unknown,
  values: readonly string[],
): boolean => {
  const text = asString(pattern);
  if (!text) return true;
  try {
    const regex = new RegExp(`^(?:${text})$`, "u");
    return values.some((value) => regex.test(value));
  } catch {
    return values.includes(text);
  }
};

/** Does `resource` fit the `target` of a patch? */
export const matchesTarget = (resource: Resource, target: unknown): boolean => {
  const { group, version, kind, name, namespace, ...rest } = asMap(target);
  const [ownGroup, ownVersion] = groupVersionOf(resource.raw);
  const ids = idsOf(resource);
  const { labels, annotations } = metadataOf(resource.raw);
  return (
    matchesPattern(group, [ownGroup]) &&
    matchesPattern(version, [ownVersion]) &&
    matchesPattern(kind, [String(resource.raw.kind)]) &&
    matchesPattern(
      name,
      ids.map((id) => id.name),
    ) &&
    matchesPattern(
      namespace,
      ids.map((id) => id.namespace),
    ) &&
    matchesLabels(labels, rest.labelSelector) &&
    matchesLabels(annotations, rest.annotationSelector)
  );
};
