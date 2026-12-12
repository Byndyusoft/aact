import type { FormatSyntax, RelationDeclOptions } from "../../formats/types";
import type { Relation, SourceLocation } from "../../model";
import type { FixContext, SourceEdit } from "../types";

/**
 * Layout helpers shared by the built-in fixes. They only look at the text
 * around a `SourceLocation` (indentation, the declaration being replaced);
 * where the edit lands is still decided by the Model's ranges. Without
 * `readSource` (a library caller that doesn't pass it) they fall back to
 * unindented, plain declarations.
 */

type ReadSource = FixContext["readSource"];

const sourceAt = (
  readSource: ReadSource,
  loc: SourceLocation,
): string | undefined => readSource?.(loc.file);

/** Leading whitespace of the line holding `loc`'s start. */
export const indentAt = (
  readSource: ReadSource,
  loc: SourceLocation,
): string => {
  const source = sourceAt(readSource, loc);
  if (source === undefined) return "";
  const offset = loc.start.offset;
  const lineStart = source.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(source.slice(lineStart, offset))?.[0] ?? "";
};

/** Every line of `text` after the first shifted right by `indent`. */
const indentContinuation = (text: string, indent: string): string =>
  text.replaceAll("\n", `\n${indent}`);

/**
 * Insert declarations on their own lines right after `anchor`, indented
 * like the anchor's line — the anchor and the new lines read as siblings.
 */
export const insertLinesAfter = (
  anchor: SourceLocation,
  decls: readonly string[],
  readSource: ReadSource,
): SourceEdit => {
  const indent = indentAt(readSource, anchor);
  return {
    kind: "insert-after",
    anchor,
    content: decls
      .map((decl) => `\n${indent}${indentContinuation(decl, indent)}`)
      .join(""),
  };
};

/** Whether `inner` lies inside `outer` (same file). */
export const isWithin = (
  inner: SourceLocation,
  outer: SourceLocation,
): boolean =>
  inner.file === outer.file &&
  inner.start.offset >= outer.start.offset &&
  inner.end.offset <= outer.end.offset;

/**
 * Replace `rel` (declared on `originalFrom`) with a relation `from → to`,
 * keeping its presentation — layout macro, implicit nested source,
 * indentation of a multi-line declaration — through
 * `FormatSyntax.restyleRelation`.
 */
export const replaceRelation = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  originalFrom: string,
  from: string,
  to: string,
  opts: RelationDeclOptions,
  syntax: FormatSyntax,
  readSource?: ReadSource,
): SourceEdit => {
  const range = rel.sourceLocation;
  const source = sourceAt(readSource, range);
  let decl = syntax.relationDecl(from, to, opts);
  if (source !== undefined && syntax.restyleRelation) {
    const original = source.slice(range.start.offset, range.end.offset);
    decl = syntax.restyleRelation(decl, original, from === originalFrom);
  }
  return {
    kind: "replace",
    range,
    content: indentContinuation(decl, indentAt(readSource, range)),
  };
};
