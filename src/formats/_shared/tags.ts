/**
 * Парсинг тегов из разных источников. Все возвращают `readonly string[]`
 * (пустой массив если нет тегов) — никаких optional'ов в Container.tags.
 */

const splitTags = (
  raw: string | undefined,
  separator: RegExp | string,
): readonly string[] =>
  raw
    ?.split(separator)
    .map((t) => t.trim())
    .filter(Boolean) ?? [];

/** Structurizr, Kubernetes and Compose: `"tag1, tag2"`. A `+` belongs to
 *  the tag (`C++`). */
export const parseCsvTags = (raw?: string): readonly string[] =>
  splitTags(raw, ",");

/** A comma has no escape in such a list: inside a tag it becomes `_`. */
const writtenCsvTag = (tag: string): string => tag.replaceAll(",", "_");

export const joinCsvTags = (tags: readonly string[]): string =>
  tags.map((tag) => writtenCsvTag(tag)).join(",");

/** A `GenerateIssue`; this layer does not know the type. */
interface TagsIssue {
  readonly source: string;
  readonly code: string;
  readonly message: string;
  readonly subjects: readonly string[];
}

/** Tells which of `nodes` have a tag that `joinCsvTags` writes differently. */
export const renamedTagsIssues = (
  source: string,
  nodes: readonly { readonly name: string; readonly tags: readonly string[] }[],
): readonly TagsIssue[] => {
  const renamed = nodes
    .filter(({ tags }) => tags.some((tag) => tag.includes(",")))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  if (renamed.length === 0) return [];
  const list = renamed.map(({ name, tags }) => {
    const changes = tags
      .filter((tag) => tag.includes(","))
      .map((tag) => `\`${tag}\` as \`${writtenCsvTag(tag)}\``);
    return `${name} (${changes.join(", ")})`;
  });
  return [
    {
      source,
      code: "tags-renamed",
      message: `A comma separates the tags in \`aact.tags\`, so it cannot be part of one; tags written differently for: ${list.join(", ")}`,
      subjects: renamed.map(({ name }) => name),
    },
  ];
};

/** C4-PlantUML `$tags=`: `"tag1+tag2"`; a comma is taken, too. */
export const parsePlantumlTags = (raw?: string): readonly string[] =>
  splitTags(raw, /[,+]/);

/**
 * LikeC4 inline `#tag` syntax — извлекает имена тегов из текста, strip'ит `#`.
 * Поддерживает alphanumeric + `-` + `_` в имени тега.
 */
export const parseHashtagTags = (raw: string): readonly string[] =>
  [...raw.matchAll(/#([\w-]+)/g)].map((m) => m[1]);
