import consola from "consola";

import type { FormatSyntax, RelationDeclOptions } from "../../formats/types";
import type { Element, Model, Relation, SourceLocation } from "../../model";
import { nestingOf } from "../../model";
import type { FixContext, SourceEdit } from "../types";
import type { NamingConvention } from "./namingUtils";
import { joinName, splitScopedName } from "./namingUtils";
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

/** The same right before `anchor`. */
export const insertLinesBefore = (
  anchor: SourceLocation,
  decls: readonly string[],
  readSource: ReadSource,
): SourceEdit => {
  const indent = indentAt(readSource, anchor);
  return {
    kind: "insert-before",
    anchor,
    content: decls
      .map((decl) => `${indentContinuation(decl, indent)}\n${indent}`)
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

type RelationFacts = Pick<
  Relation,
  "tags" | "link" | "sprite" | "properties" | "order"
>;

/** Whether `rel` says something that is lost if only `kept` stays. */
export const saysMoreThan = (
  rel: RelationFacts,
  kept: RelationFacts,
): boolean =>
  rel.tags.some((tag) => !kept.tags.includes(tag)) ||
  (rel.order !== undefined && rel.order !== kept.order) ||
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
 * Whether a parent of `from` has a relation to `to`, or to a parent of
 * `to`, with this description. A new `from → to` would imply it, and the
 * format takes the written one for a second (`impliesParentRelations`).
 * One that stands before `at`, the place of the new relation, is no trouble:
 * the format implies nothing where a relation is already there.
 */
export const parentsSay = (
  from: string,
  to: string,
  label: string,
  at: SourceLocation,
  {
    model,
    syntax,
    readingOrder,
  }: Pick<FixContext, "model" | "syntax" | "readingOrder">,
): boolean => {
  if (!syntax.impliesParentRelations) return false;
  const { ancestorsOf } = nestingOf(model);
  const targets = new Set([to, ...ancestorsOf(to)]);
  return [from, ...ancestorsOf(from)].some((name) =>
    model.boundaries[name]?.relations?.some(
      (r) =>
        targets.has(r.to) &&
        (r.description ?? "") === label &&
        !(r.sourceLocation && isBefore(r.sourceLocation, at, readingOrder)),
    ),
  );
};

/** Whether `rel` has to move below the declaration of `to`. There its source
 *  is written out, so it needs an identifier. */
const hasToMove = (
  rel: Relation & { readonly sourceLocation: SourceLocation },
  to: Element | string,
  { readingOrder }: Pick<FixContext, "readingOrder">,
): to is Element & { readonly sourceLocation: SourceLocation } =>
  typeof to !== "string" &&
  to.sourceLocation !== undefined &&
  isBefore(rel.sourceLocation, to.sourceLocation, readingOrder);

/**
 * Whether a parent of `caller` has the relation as well; says so. Rewiring
 * only the nested one would leave the parent's, and the same violation
 * with it — unless the parent also holds `next`, the element the new
 * relation goes through.
 */
export const isRepeatedByParent = (
  ruleName: string,
  rel: Relation,
  caller: Element,
  next: string,
  model: Model,
): boolean => {
  const { ancestorsOf } = nestingOf(model);
  const shared = new Set(ancestorsOf(next));
  const parent = ancestorsOf(caller.name).find(
    (name) =>
      !shared.has(name) &&
      model.boundaries[name]?.relations?.some((r) => r.to === rel.to),
  );
  if (parent === undefined) return false;
  consola.warn(
    `fix ${ruleName}: "${parent}", which contains "${caller.name}", has a relation to "${rel.to}" as well — remove or rewire it by hand, then re-run`,
  );
  return true;
};

/** Whether `redirectRelation` can write the relation; says why not. */
export const canRedirect = (
  ruleName: string,
  rel: Relation & { readonly sourceLocation: SourceLocation },
  caller: Element,
  to: Element | string,
  ctx: Pick<FixContext, "model" | "syntax" | "readSource" | "readingOrder">,
): boolean => {
  if (isRepeatedByParent(ruleName, rel, caller, rel.to, ctx.model))
    return false;
  if (!hasToMove(rel, to, ctx) || isNameable(caller, ctx)) return true;
  consola.warn(`fix ${ruleName}: ${namelessWarning(caller.label)}`);
  return false;
};

/** Whether the model has `name`, whatever its case: Structurizr takes
 *  `ordersRepo` and `OrdersREPO` for one identifier. */
export const isNameTaken = (model: Model, name: string): boolean => {
  if (name in model.elements || name in model.boundaries) return true;
  const wanted = name.toLowerCase();
  return [
    ...Object.keys(model.elements),
    ...Object.keys(model.boundaries),
  ].some((n) => n.toLowerCase() === wanted);
};

/** Whether two names are one to the format: Structurizr ignores case. */
export const isSameName = (
  a: string,
  b: string,
  { syntax }: Pick<FixContext, "syntax">,
): boolean =>
  a === b ||
  (syntax.impliesParentRelations === true &&
    a.toLowerCase() === b.toLowerCase());

/**
 * Lower-cased local names that may be taken in `scope` (`shop.`, or "" for
 * the whole file). The source declares them without their scope, so for one
 * these are the names in the parent's text, and those no element explains:
 * a group in a file the parent includes.
 */
const declaredIn = (
  scope: string,
  {
    model,
    declaredNames,
    syntax,
    readSource,
  }: Pick<FixContext, "model" | "declaredNames" | "syntax" | "readSource">,
): ReadonlySet<string> => {
  const declared = declaredNames?.() ?? new Set<string>();
  if (scope === "") return declared;
  const local = (name: string): string =>
    splitScopedName(name).local.toLowerCase();
  const known = new Set(
    [...Object.keys(model.elements), ...Object.keys(model.boundaries)].map(
      local,
    ),
  );
  const range = model.boundaries[scope.slice(0, -1)]?.sourceLocation;
  const text =
    range &&
    sourceAt(readSource, range)?.slice(range.start.offset, range.end.offset);
  return new Set([
    ...[...declared].filter((name) => !known.has(name)),
    ...(syntax.identifiersDeclared?.(text ?? "") ?? []),
  ]);
};

/**
 * `wanted`, or with a number when something outside the model has it: a
 * group, a relation, a deployment node. For a name the model doesn't have
 * (`isNameTaken`). A scoped one (`shop.db`) is taken by what its parent
 * declares (`declaredIn`).
 */
export const freeName = (
  wanted: string,
  convention: NamingConvention,
  ctx: Pick<FixContext, "model" | "declaredNames" | "syntax" | "readSource">,
): string => {
  const { model } = ctx;
  const { scope } = splitScopedName(wanted);
  const declared = declaredIn(scope, ctx);
  let name = wanted;
  let n = 1;
  while (
    declared.has(splitScopedName(name).local.toLowerCase()) ||
    (n > 1 && isNameTaken(model, name))
  ) {
    n += 1;
    name = joinName(wanted, String(n), convention);
  }
  return name;
};

/** The system or container `name` is directly in. */
export const parentOf = (model: Model, name: string): string | undefined =>
  nestingOf(model)
    .ancestorsOf(name)
    .find((b) => model.boundaries[b]?.kind !== "Enterprise");

/** Parent and label → who has it, built once per model. */
const labelsOf = new WeakMap<Model, ReadonlyMap<string, string>>();
const labelKey = (parent: string | undefined, label: string): string =>
  JSON.stringify([parent ?? "", label.trim()]);

/**
 * What is already called `label` where a new element next to `anchor`
 * goes. Structurizr rejects two containers of one system (components of one
 * container, systems) with the same name; another case is another name. It is
 * likely what the fix is about to add, so the fix is withheld rather than
 * numbered.
 */
export const siblingLabelled = (
  label: string,
  anchor: string,
  { model, syntax }: Pick<FixContext, "model" | "syntax">,
): string | undefined => {
  if (!syntax.impliesParentRelations) return undefined;
  let labels = labelsOf.get(model);
  if (!labels) {
    labels = new Map(
      [
        ...Object.values(model.elements),
        ...Object.values(model.boundaries),
      ].map((n) => [labelKey(parentOf(model, n.name), n.label), n.name]),
    );
    labelsOf.set(model, labels);
  }
  return labels.get(labelKey(parentOf(model, anchor), label));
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
  ctx: Pick<FixContext, "model" | "syntax" | "readSource" | "readingOrder">,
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
  const at = hasToMove(rel, to, ctx) ? to.sourceLocation : rel.sourceLocation;
  const isTaken = (label: string): boolean =>
    existing(label) !== undefined ||
    parentsSay(caller.name, target, label, at, ctx);
  const description = isTaken(rel.description ?? "")
    ? distinctDescription(
        rel.description,
        splitScopedName(rel.to).local,
        isTaken,
      )
    : rel.description;
  rewired.set(keyOf(description ?? ""), rel);
  // The DB protocol (SQL, PostgreSQL…) described the old edge; the new one
  // is a call to a repo or a service, so it is dropped.
  const opts = { description, tags: rel.tags };

  // An element has to be declared before a relation names it.
  if (hasToMove(rel, to, ctx)) {
    return [
      { kind: "remove", range: rel.sourceLocation },
      insertLinesAfter(
        to.sourceLocation,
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
