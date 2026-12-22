import type { FormatSyntax, RelationDeclOptions } from "../../formats/types";
import type { Element, Relation, SourceLocation } from "../../model";
import { nestingOf } from "../../model";
import type { FixContext, SourceEdit } from "../types";
import { splitScopedName } from "./namingUtils";
import { isBefore } from "./sourceOrder";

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

/**
 * Whether a relation written elsewhere can name `element`: it has an
 * identifier, and so does every parent its name is made of (`shop.db`).
 */
export const isNameable = (
  element: Pick<Element, "name" | "sourceLocation">,
  {
    model,
    syntax,
    readSource,
  }: Pick<FixContext, "model" | "syntax" | "readSource">,
): boolean =>
  [
    element,
    ...nestingOf(model)
      .ancestorsOf(element.name)
      .filter((name) => element.name.startsWith(`${name}.`))
      .map((name) => model.boundaries[name]),
  ].every((node) => {
    const source =
      node.sourceLocation && sourceAt(readSource, node.sourceLocation);
    return (
      source === undefined || syntax.canReference?.(node, source) !== false
    );
  });

export const namelessWarning = (label: string): string =>
  `"${label}" is declared without an identifier (or what it is nested in is), so a relation can't name it — give it one (\`name = …\`) and re-run`;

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

/** Relations written so far in one fix run, by from, to and description. */
export type RewiredRelations = Map<string, RelationFacts>;

type RelationFacts = Pick<Relation, "tags" | "link" | "sprite" | "properties">;

/** Whether `rel` says something that is lost if only `kept` stays. */
export const saysMoreThan = (
  rel: RelationFacts,
  kept: RelationFacts,
): boolean =>
  rel.tags.some((tag) => !kept.tags.includes(tag)) ||
  (rel.link !== undefined && rel.link !== kept.link) ||
  (rel.sprite !== undefined && rel.sprite !== kept.sprite) ||
  Object.entries(rel.properties ?? {}).some(
    ([key, value]) => kept.properties?.[key] !== value,
  );

/** `description (hint)`, or with a number when that is taken as well. */
export const distinctDescription = (
  description: string | undefined,
  hint: string,
  isTaken: (description: string) => boolean,
): string => {
  const base = `${description ?? ""} (${hint})`.trim();
  let candidate = base;
  let n = 1;
  while (isTaken(candidate)) {
    n += 1;
    candidate = `${base} ${n}`;
  }
  return candidate;
};

/**
 * Point `rel` of `caller` at `to` instead. If the caller already has, or
 * this run already gave it, a relation there with the same description,
 * Structurizr rejects a second one alike: the old one just goes, unless it
 * says more — then its description tells the two apart.
 */
export const redirectRelation = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  caller: Element,
  to: Element | string,
  rewired: RewiredRelations,
  ctx: Pick<FixContext, "syntax" | "readSource" | "readingOrder">,
): SourceEdit[] => {
  const target = typeof to === "string" ? to : to.name;
  const keyOf = (label: string): string =>
    JSON.stringify([caller.name, target, label]);
  const existing = (label: string): RelationFacts | undefined =>
    rewired.get(keyOf(label)) ??
    caller.relations.find(
      (r) => r.to === target && (r.description ?? "") === label,
    );
  const same = existing(rel.description ?? "");
  if (same && !saysMoreThan(rel, same))
    return [{ kind: "remove", range: rel.sourceLocation }];
  const description = same
    ? distinctDescription(
        rel.description,
        splitScopedName(rel.to).local,
        (label) => existing(label) !== undefined,
      )
    : rel.description;
  rewired.set(keyOf(description ?? ""), rel);
  // The DB protocol (SQL, PostgreSQL…) described the old edge; the new one
  // is a call to a repo or a service, so it is dropped.
  const opts = { description, tags: rel.tags };

  const declared = typeof to === "string" ? undefined : to.sourceLocation;
  // An element has to be declared before a relation names it.
  if (declared && isBefore(rel.sourceLocation, declared, ctx.readingOrder)) {
    return [
      { kind: "remove", range: rel.sourceLocation },
      insertLinesAfter(
        declared,
        [movedRelation(rel, caller.name, target, opts, ctx)],
        ctx.readSource,
      ),
    ];
  }
  return [
    replaceRelation(
      rel,
      caller.name,
      caller.name,
      target,
      opts,
      ctx.syntax,
      ctx.readSource,
    ),
  ];
};

/**
 * `rel` as `from → to`, to be written somewhere else: everything the
 * author wrote stays, only the source is spelled out.
 */
export const movedRelation = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  from: string,
  to: string,
  opts: RelationDeclOptions,
  { syntax, readSource }: Pick<FixContext, "syntax" | "readSource">,
): string => {
  const range = rel.sourceLocation;
  const original = sourceAt(readSource, range)?.slice(
    range.start.offset,
    range.end.offset,
  );
  const rewritten =
    original &&
    syntax.rewriteRelation?.(
      original,
      {
        // No element has this name: the source is always written.
        from: "",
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
        keepBidirectional: opts.bidirectional,
      },
    );
  if (!rewritten) return syntax.relationDecl(from, to, opts);
  // The new place brings its own indentation.
  const indent = indentAt(readSource, range);
  return rewritten.trimStart().replaceAll(`\n${indent}`, "\n");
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
