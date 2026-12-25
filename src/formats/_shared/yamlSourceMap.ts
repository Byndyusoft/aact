import type { CST, Document, Node, Pair, Scalar } from "yaml";
import { isAlias, isMap, isPair, isScalar, isSeq } from "yaml";

import type { SourceLocation, SourcePosition } from "../../model";

/**
 * YAML CST range (`[startOffset, valueEndOffset, nodeEndOffset]` per
 * yaml@2 docs) → aact `SourceLocation`. Offset → line/col — бинарным поиском по
 * началам строк.
 *
 * Использование `yaml` package CST API — каждый node имеет `range`
 * после `parseDocument(source, { keepSourceTokens: true })`.
 */

export interface OffsetTable {
  readonly source: string;
  /** Файл (абсолют или relative как передан loader'у). */
  readonly file: string;
}

/** Offsets the lines of a file start at, counted once per table. */
const lineStartsOf = new WeakMap<OffsetTable, readonly number[]>();

const offsetToPosition = (
  table: OffsetTable,
  offset: number,
): SourcePosition => {
  if (offset <= 0) return { line: 1, col: 1, offset: 0 };
  let starts = lineStartsOf.get(table);
  if (!starts) {
    starts = [0, ...[...table.source.matchAll(/\n/gu)].map((m) => m.index + 1)];
    lineStartsOf.set(table, starts);
  }
  const clipped = Math.min(offset, table.source.length);
  let low = 0;
  let high = starts.length;
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= clipped) low = middle;
    else high = middle;
  }
  return Object.freeze({
    line: low + 1,
    col: clipped - starts[low] + 1,
    offset: clipped,
  });
};

export const rangeToLocation = (
  table: OffsetTable,
  range:
    CST.SourceToken["offset"] | readonly [number, number, number?] | undefined,
): SourceLocation | undefined => {
  if (range === undefined) return undefined;
  // yaml CST stores triple [start, valueEnd, nodeEnd]; AST node.range
  // also triple. Accept either Array-of-3 or a single offset number
  // (CST token form), which we treat as zero-length range.
  if (typeof range === "number") {
    const pos = offsetToPosition(table, range);
    return Object.freeze({ file: table.file, start: pos, end: pos });
  }
  const [start, , end] = range;
  const endOffset = end ?? start;
  return Object.freeze({
    file: table.file,
    start: offsetToPosition(table, start),
    end: offsetToPosition(table, endOffset),
  });
};

/**
 * Извлекает `SourceLocation` для конкретного ключа в map-node — то
 * есть для записи `services.X:` в compose-файле точно ту строку где
 * объявлен service `X`. Используется на каждом mapping элементе.
 */
export const keyLocation = (
  table: OffsetTable,
  pair: Pair<unknown, unknown> | undefined,
): SourceLocation | undefined => {
  if (!pair || !isPair(pair)) return undefined;
  const keyNode = pair.key;
  if (isScalar(keyNode) && Array.isArray(keyNode.range)) {
    return rangeToLocation(table, keyNode.range);
  }
  return undefined;
};

/**
 * YAML merge key (`<<`). With `merge: true` the parser turns the key
 * scalar's value into a `Symbol("<<")`; without it, it stays the plain
 * string — accept both so a lookup never depends on the parse option.
 */
const isMergeKey = (key: unknown): boolean => {
  if (!isScalar(key)) return false;
  const { value } = key;
  return (
    value === "<<" || (typeof value === "symbol" && value.description === "<<")
  );
};

const deref = (node: unknown, doc: Document | undefined): unknown =>
  isAlias(node) && doc ? node.resolve(doc) : node;

/**
 * Найти `Pair` в `Map` по строковому ключу. Возвращает `undefined` если
 * ключа нет — caller сам решает что делать (часто просто `undefined`
 * sourceLocation для derived Element).
 *
 * Merge keys (`<<: *anchor`, `<<: [*a, *b]`) are followed when `doc` is
 * given (aliases resolve against it): own keys win, then merge sources
 * in order — the same precedence `toJSON()` uses. A pair found through
 * a merge points at the anchor definition, which is where the value is
 * actually written.
 */
export const findKeyPair = (
  mapNode: Node | undefined,
  key: string,
  doc?: Document,
): Pair<unknown, unknown> | undefined =>
  findKeyPairIn(mapNode, key, doc, new Set());

const findKeyPairIn = (
  mapNode: unknown,
  key: string,
  doc: Document | undefined,
  seen: Set<unknown>,
): Pair<unknown, unknown> | undefined => {
  const node = deref(mapNode, doc);
  if (!node || !isMap(node) || seen.has(node)) return undefined;
  seen.add(node);
  const merges: unknown[] = [];
  for (const item of node.items) {
    const k = item.key as Scalar | null | undefined;
    if (k && isScalar(k) && k.value === key) return item;
    if (isMergeKey(k)) merges.push(item.value);
  }
  for (const merge of merges) {
    const sources = isSeq(merge) ? merge.items : [merge];
    for (const source of sources) {
      const found = findKeyPairIn(source, key, doc, seen);
      if (found) return found;
    }
  }
  return undefined;
};

/**
 * Получить локацию scalar value по ключу map-node. Использовуется для
 * relation entries (`depends_on: db` → location of `db` token).
 */
export const valueLocationFor = (
  table: OffsetTable,
  mapNode: Node | undefined,
  key: string,
  doc?: Document,
): SourceLocation | undefined => {
  const pair = findKeyPair(mapNode, key, doc);
  if (!pair) return undefined;
  const valueNode = pair.value;
  if (
    valueNode &&
    typeof valueNode === "object" &&
    "range" in valueNode &&
    Array.isArray(valueNode.range)
  ) {
    return rangeToLocation(
      table,
      (valueNode as { range: readonly [number, number, number?] }).range,
    );
  }
  return undefined;
};

/** Where a scalar item of a list is written. */
export const itemLocation = (
  table: OffsetTable,
  listNode: unknown,
  value: string,
  doc?: Document,
): SourceLocation | undefined => {
  const list = deref(listNode, doc);
  if (!isSeq(list)) return undefined;
  const item = list.items.find((node) => {
    const scalar = deref(node, doc);
    return isScalar(scalar) && scalar.value === value;
  }) as Node | undefined;
  // Without the trailing comment and line break, which `range[2]` includes.
  return item?.range
    ? rangeToLocation(table, [item.range[0], item.range[1], item.range[1]])
    : undefined;
};

/**
 * Parse options shared by every YAML loader: merge keys (`<<: *anchor`)
 * are resolved — compose `x-` extension fragments and k8s anchors lean on
 * them, and ignoring them silently drops the merged-in keys
 * (`depends_on`, `env`). Source tokens stay on so node ranges map back
 * to the file.
 */
export const YAML_PARSE_OPTIONS = Object.freeze({
  merge: true,
  keepSourceTokens: true,
} as const);

/** The plain value of a document. `yaml` allows 100 aliases by default,
 *  which a compose file with a shared `<<: *defaults` in every service
 *  outgrows; the limit against alias bombs stays, only higher. */
export const documentToPlain = (document: Document): unknown =>
  document.toJS({ json: true, maxAliasCount: 100_000 }) as unknown;

/** Error-level YAML syntax error in a loader input file. */
export class YamlParseError extends Error {
  readonly file: string;
  readonly line: number | undefined;
  readonly column: number | undefined;

  constructor(
    formatLabel: string,
    file: string,
    errors: readonly YamlErrorLike[],
  ) {
    const summary = errors
      .slice(0, 5)
      .map((e) => {
        const pos = e.linePos?.[0];
        // yaml appends " at line L, column C:" plus a source excerpt;
        // the position is already in the prefix, keep just the reason.
        const reason = e.message
          .split("\n", 1)[0]
          .replace(/ at line \d+, column \d+:?$/, "");
        return `  ${file}:${pos?.line ?? "?"}:${pos?.col ?? "?"} ${reason}`;
      })
      .join("\n");
    const more =
      errors.length > 5 ? `\n  ...and ${errors.length - 5} more.` : "";
    super(`Failed to parse ${formatLabel} YAML ${file}:\n${summary}${more}`);
    this.name = "YamlParseError";
    this.file = file;
    this.line = errors[0]?.linePos?.[0]?.line;
    this.column = errors[0]?.linePos?.[0]?.col;
  }
}

interface YamlErrorLike {
  readonly message: string;
  readonly linePos?: readonly [{ line: number; col: number }, ...unknown[]];
}

/**
 * Throws `YamlParseError` when a parsed document carries syntax errors.
 * Matches the other text formats (PlantUML, Structurizr DSL): a file that
 * does not parse is a tool error (exit 2), not a partial model.
 */
export const assertYamlParsed = (
  docs: Document | readonly Document[],
  file: string,
  formatLabel: string,
): void => {
  const list: readonly Document[] = Array.isArray(docs) ? docs : [docs];
  const errors = list.flatMap((d) => d.errors);
  if (errors.length > 0) throw new YamlParseError(formatLabel, file, errors);
};

export { type Document } from "yaml";
