import type { FormatSyntax, RelationDeclOptions } from "../../formats/types";
import type { Element, Relation, SourceLocation } from "../../model";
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

/** `RelationDeclOptions.tags` as a list (a legacy plain string is one tag). */
const tagList = (
  tags: RelationDeclOptions["tags"],
): readonly string[] | undefined => (typeof tags === "string" ? [tags] : tags);

export interface ReplaceRelationOptions {
  /**
   * Keep a bidirectional declaration (C4-PUML `BiRel`) bidirectional.
   * Off by default: the rewired edge is `from → to`, and the reverse
   * edge `to → from` would be new architecture nobody asked for.
   */
  readonly keepBidirectional?: boolean;
}

/** Relations written so far in one fix run: from, to and description. */
export type RewiredRelations = Set<string>;

/**
 * Point `rel` of `caller` at `to` instead. If the caller already has, or
 * this run already gave it, a relation there with the same description,
 * the old one just goes: Structurizr rejects two alike.
 */
export const redirectRelation = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  caller: Pick<Element, "name" | "relations">,
  to: string,
  rewired: RewiredRelations,
  syntax: FormatSyntax,
  readSource?: ReadSource,
): SourceEdit => {
  const label = rel.description ?? "";
  const key = JSON.stringify([caller.name, to, label]);
  const isRepeated =
    rewired.has(key) ||
    caller.relations.some(
      (r) => r.to === to && (r.description ?? "") === label,
    );
  if (isRepeated) return { kind: "remove", range: rel.sourceLocation };
  rewired.add(key);
  return replaceRelation(
    rel,
    caller.name,
    caller.name,
    to,
    // The DB protocol (SQL, PostgreSQL…) described the old edge; the new
    // one is a call to a repo or a service, so it is dropped.
    { description: rel.description, tags: rel.tags },
    syntax,
    readSource,
  );
};

/**
 * Replace `rel` (declared on `originalFrom`) with a relation `from → to`
 * carrying `opts` (an absent `technology` drops the old one).
 *
 * When the format can, only what changes is edited in place —
 * `FormatSyntax.rewriteRelation` swaps an endpoint or a label and keeps
 * the rest of the declaration (`$link`, `$sprite`, extra arguments, a
 * `RelIndex` index, a Structurizr identifier or `{ … }` block) as the
 * author wrote it. Otherwise the declaration is regenerated from
 * `relationDecl`, keeping its presentation — layout macro, implicit
 * nested source, indentation — through `FormatSyntax.restyleRelation`.
 */
export const replaceRelation = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  originalFrom: string,
  from: string,
  to: string,
  opts: RelationDeclOptions,
  syntax: FormatSyntax,
  readSource?: ReadSource,
  options?: ReplaceRelationOptions,
): SourceEdit => {
  const range = rel.sourceLocation;
  const source = sourceAt(readSource, range);
  const original = source?.slice(range.start.offset, range.end.offset);
  if (original !== undefined && syntax.rewriteRelation) {
    const rewritten = syntax.rewriteRelation(
      original,
      {
        from: originalFrom,
        to: rel.to,
        description: rel.description,
        technology: rel.technology,
        tags: rel.tags,
      },
      {
        from,
        to,
        description: opts.description,
        technology: opts.technology,
        tags: tagList(opts.tags) ?? [],
        keepBidirectional: options?.keepBidirectional,
      },
    );
    if (rewritten !== undefined)
      return { kind: "replace", range, content: rewritten };
  }
  let decl = syntax.relationDecl(from, to, opts);
  if (original !== undefined && syntax.restyleRelation) {
    decl = syntax.restyleRelation(decl, original, from === originalFrom);
  }
  return {
    kind: "replace",
    range,
    content: indentContinuation(decl, indentAt(readSource, range)),
  };
};
