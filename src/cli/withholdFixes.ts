import path from "node:path";

import consola from "consola";

import type { FormatSyntax, RelationEnds, SourceSpan } from "../formats/types";
import type { Model, Relation, SourceLocation } from "../model";
import { allRelations, nestingOf } from "../model";
import { editLocation } from "../rules/lib/applyEdits";
import type { FixResult, Violation } from "../rules/types";

type ReadSource = (file: string) => string | undefined;

/** Relations no fix may rewire: location → why. */
export type PinnedRelations = ReadonlyMap<string, string>;

export const locationKey = (loc: SourceLocation): string =>
  `${path.resolve(loc.file)}:${loc.start.offset}:${loc.end.offset}`;

/** Structurizr identifiers ignore case. */
const pairKey = (from: string, to: string): string =>
  JSON.stringify([from.toLowerCase(), to.toLowerCase()]);

/** Statements that are the relation of more than one element — a selector's
 *  body, a fragment included twice — by location, with those elements. */
const sharedStatements = (
  model: Model,
): ReadonlyMap<string, readonly string[]> => {
  const byLocation = new Map<string, Map<string, string>>();
  for (const { from, relation } of allRelations(model)) {
    const loc = relation.sourceLocation;
    if (!loc) continue;
    const key = locationKey(loc);
    const pairs = byLocation.get(key) ?? new Map<string, string>();
    byLocation.set(key, pairs);
    // Both directions of a `BiRel` are one relation.
    const pair =
      from.name < relation.to
        ? pairKey(from.name, relation.to)
        : pairKey(relation.to, from.name);
    if (!pairs.has(pair)) pairs.set(pair, from.name);
  }
  return new Map(
    [...byLocation]
      .filter(([, pairs]) => pairs.size > 1)
      .map(([key, pairs]) => [key, [...new Set(pairs.values())]]),
  );
};

/**
 * Relations that something outside the model depends on: a step of a
 * dynamic view, or a name (`r1 = a -> b`) used elsewhere. Rewiring one
 * makes a file the format's own tools reject, even if aact still reads it.
 */
export const findPinnedRelations = (
  model: Model,
  syntax: FormatSyntax,
  files: readonly string[],
  readSource: ReadSource,
  sources?: readonly SourceSpan[],
  selected: readonly RelationEnds[] = [],
): PinnedRelations => {
  const pinned = new Map<string, string>();
  // As read, with `!include`s in place: a view may keep its steps in a
  // file of their own.
  const whole = (sources ?? [])
    .map((span) => readSource(span.file)?.slice(span.start, span.end) ?? "")
    .join("\n");
  const texts = [whole, ...files.flatMap((file) => readSource(file) ?? [])];
  // A step back is the response to the same relation.
  const shown = new Set(
    [
      ...selected,
      ...texts.flatMap((t) => syntax.relationsInViews?.(t) ?? []),
    ].flatMap((s) => [pairKey(s.from, s.to), pairKey(s.to, s.from)]),
  );
  let used: readonly ReadonlySet<string>[] | undefined;
  const { ancestorsOf } = nestingOf(model);
  const isSystem = (name: string): boolean =>
    model.boundaries[name]?.kind === "System";
  const callersOf = new Map<string, string[]>();
  for (const { from, relation } of allRelations(model)) {
    const callers = callersOf.get(relation.to);
    if (callers) callers.push(from.name);
    else callersOf.set(relation.to, [from.name]);
  }
  // A view may show what a relation of nested elements implies. The implied
  // one stays when what the fix puts in between is inside `parent` as well,
  // and that is so when every caller is.
  const staysImplied = (parent: string, to: string): boolean =>
    ancestorsOf(to).length === 0 &&
    (callersOf.get(to) ?? []).every(
      (name) => name === parent || ancestorsOf(name).includes(parent),
    );
  const isShown = (from: string, to: string): boolean =>
    shown.has(pairKey(from, "*")) ||
    shown.has(pairKey("*", to)) ||
    [from, ...ancestorsOf(from)].some((f) =>
      [to, ...ancestorsOf(to)].some((t) => {
        if (!shown.has(pairKey(f, t))) return false;
        if (f === from && t === to) return true;
        if (isSystem(t) && t !== to) return false;
        return f === from || !staysImplied(f, to);
      }),
    );
  const shared = sharedStatements(model);
  for (const { from, relation } of allRelations(model)) {
    const loc = relation.sourceLocation;
    if (!loc) continue;
    const several = shared.get(locationKey(loc));
    if (several) {
      pinned.set(
        locationKey(loc),
        `one line gives a relation to several elements (${several.join(", ")}) — rewiring it would change them all, change it by hand`,
      );
      continue;
    }
    if (shown.size > 0 && isShown(from.name, relation.to)) {
      pinned.set(
        locationKey(loc),
        `a dynamic view shows "${from.name} -> ${relation.to}", or a deployment or a selector refers to it — rewiring the relation would break or change that, change both by hand`,
      );
      continue;
    }
    const original = readSource(loc.file)?.slice(
      loc.start.offset,
      loc.end.offset,
    );
    const name = original && syntax.relationIdentifier?.(original);
    if (!name) continue;
    used ??= texts.map((text) => syntax.identifiersUsed?.(text) ?? new Set());
    if (used.some((words) => words.has(name.toLowerCase()))) {
      pinned.set(
        locationKey(loc),
        `"${name}" (${from.name} -> ${relation.to}) is referred to elsewhere — rewiring the relation would change what that means, change both by hand`,
      );
    }
  }
  return pinned;
};

/** Says which reported relations are left alone, and why. */
export const warnAboutPinned = (
  ruleName: string,
  violations: readonly Violation[],
  model: Model,
  pinned: PinnedRelations,
): void => {
  if (pinned.size === 0) return;
  const reasons = new Set<string>();
  const byEnd = new Map<string, { from: string; relation: Relation }[]>();
  for (const { from, relation } of allRelations(model)) {
    if (!relation.sourceLocation) continue;
    if (!pinned.has(locationKey(relation.sourceLocation))) continue;
    for (const name of [from.name, relation.to]) {
      const list = byEnd.get(name) ?? [];
      list.push({ from: from.name, relation });
      byEnd.set(name, list);
    }
  }
  for (const violation of violations) {
    const mentioned = new Set(
      [violation, ...(violation.relatedLocations ?? [])].flatMap((v) =>
        v.sourceLocation ? [locationKey(v.sourceLocation)] : [],
      ),
    );
    const isMentioned = (loc: SourceLocation | undefined): boolean =>
      loc !== undefined && mentioned.has(locationKey(loc));
    for (const { from, relation } of byEnd.get(violation.target) ?? []) {
      const other = from === violation.target ? relation.to : from;
      const element = model.elements[other] ?? model.boundaries[other];
      if (
        isMentioned(relation.sourceLocation) ||
        isMentioned(element?.sourceLocation)
      ) {
        reasons.add(pinned.get(locationKey(relation.sourceLocation!))!);
      }
    }
  }
  for (const why of reasons) consola.warn(`fix ${ruleName}: ${why}`);
};

/**
 * The built-in fixes don't see where a pinned relation is, so they leave it
 * alone; this catches a custom rule that found it some other way.
 */
export const withoutPinnedEdits = (
  fixes: readonly FixResult[],
  pinned: PinnedRelations,
): readonly FixResult[] =>
  fixes.filter((fix) => {
    for (const edit of fix.edits) {
      if (edit.kind !== "replace" && edit.kind !== "remove") continue;
      const why = pinned.get(locationKey(editLocation(edit)));
      if (why === undefined) continue;
      consola.warn(`fix ${fix.ruleId}: ${why}`);
      return false;
    }
    return true;
  });
