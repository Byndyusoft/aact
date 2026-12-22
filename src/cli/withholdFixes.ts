import path from "node:path";

import consola from "consola";

import type { FormatSyntax } from "../formats/types";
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
): PinnedRelations => {
  const pinned = new Map<string, string>();
  const texts = files.flatMap((file) => readSource(file) ?? []);
  // A step back is the response to the same relation.
  const shown = new Set(
    texts
      .flatMap((text) => syntax.relationsInViews?.(text) ?? [])
      .flatMap((s) => [pairKey(s.from, s.to), pairKey(s.to, s.from)]),
  );
  let used: readonly ReadonlySet<string>[] | undefined;
  const { ancestorsOf } = nestingOf(model);
  const isSystem = (name: string): boolean =>
    model.boundaries[name]?.kind === "System";
  // A view may show what a relation of nested elements implies. Between two
  // systems the implied one stays: a rewired relation connects the same two.
  const isShown = (from: string, to: string): boolean =>
    [from, ...ancestorsOf(from)].some((f) =>
      [to, ...ancestorsOf(to)].some((t) => {
        if (!shown.has(pairKey(f, t))) return false;
        if (f === from && t === to) return true;
        if (isSystem(t) && t !== to) return false;
        return !isSystem(f) || f === from || ancestorsOf(to).length > 0;
      }),
    );
  for (const { from, relation } of allRelations(model)) {
    const loc = relation.sourceLocation;
    if (!loc) continue;
    if (shown.size > 0 && isShown(from.name, relation.to)) {
      pinned.set(
        locationKey(loc),
        `a dynamic view shows "${from.name} -> ${relation.to}" — rewiring the relation would break the view, change both by hand`,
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
