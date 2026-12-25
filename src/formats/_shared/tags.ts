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

/** C4-PlantUML `$tags=`: `"tag1+tag2"`; a comma is taken, too. */
export const parsePlantumlTags = (raw?: string): readonly string[] =>
  splitTags(raw, /[,+]/);

/**
 * LikeC4 inline `#tag` syntax — извлекает имена тегов из текста, strip'ит `#`.
 * Поддерживает alphanumeric + `-` + `_` в имени тега.
 */
export const parseHashtagTags = (raw: string): readonly string[] =>
  [...raw.matchAll(/#([\w-]+)/g)].map((m) => m[1]);
