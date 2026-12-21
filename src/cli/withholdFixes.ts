import consola from "consola";

import type { FormatSyntax } from "../formats/types";
import type { Model, SourceLocation } from "../model";
import { allRelations, nestingOf } from "../model";
import { editLocation } from "../rules/lib/applyEdits";
import type { FixResult } from "../rules/types";

const locationKey = (loc: SourceLocation): string =>
  `${loc.file}:${loc.start.offset}:${loc.end.offset}`;

const pairKey = (from: string, to: string): string =>
  JSON.stringify([from, to]);

/** Whether text a fix writes names `name` as an end of a relation. */
const namesInRelation = (content: string, name: string): boolean =>
  content.split("\n").some((line) => {
    const arrow = line.indexOf("->");
    if (arrow === -1) return false;
    const target = line.slice(arrow + 2).trim();
    return (
      line.slice(0, arrow).trim() === name ||
      target === name ||
      target.startsWith(`${name} `)
    );
  });

/** Location of each relation a view shows → how to name it in a message. */
const relationsShown = (
  model: Model,
  steps: readonly { readonly from: string; readonly to: string }[],
): ReadonlyMap<string, string> => {
  const found = new Map<string, string>();
  if (steps.length === 0) return found;
  // A step back is the response to the same relation.
  const shown = new Set(
    steps.flatMap((s) => [pairKey(s.from, s.to), pairKey(s.to, s.from)]),
  );
  const { ancestorsOf } = nestingOf(model);
  // A view of containers may show what a relation of components implies.
  // Not so for systems: a rewired relation stays between the same two.
  const withContainers = (name: string): string[] => [
    name,
    ...ancestorsOf(name).filter(
      (n) => model.boundaries[n]?.kind === "Container",
    ),
  ];
  for (const { from, relation } of allRelations(model)) {
    if (!relation.sourceLocation) continue;
    const isShown = withContainers(from.name).some((f) =>
      withContainers(relation.to).some((t) => shown.has(pairKey(f, t))),
    );
    if (isShown) {
      found.set(
        locationKey(relation.sourceLocation),
        `${from.name} -> ${relation.to}`,
      );
    }
  }
  return found;
};

/**
 * Leaves out fixes the source can't express: they would write a name that
 * nothing outside the element's own block can use, or take away a relation
 * that a view shows step by step. Either makes a file the format's own
 * tools reject, even if aact still reads it.
 */
export const withholdInexpressible = (
  fixes: readonly FixResult[],
  model: Model,
  syntax: FormatSyntax,
  files: readonly string[],
  readSource: (file: string) => string | undefined,
): readonly FixResult[] => {
  if (fixes.length === 0) return fixes;
  const nameless = Object.values(model.elements).filter((element) => {
    if (!element.sourceLocation) return false;
    const source = readSource(element.sourceLocation.file);
    return (
      source !== undefined && syntax.canReference?.(element, source) === false
    );
  });
  const shown = relationsShown(
    model,
    files.flatMap((file) => {
      const source = readSource(file);
      return source === undefined
        ? []
        : (syntax.relationsInViews?.(source) ?? []);
    }),
  );

  const obstacle = (fix: FixResult): string | undefined => {
    for (const edit of fix.edits) {
      const step = shown.get(locationKey(editLocation(edit)));
      if (step) {
        return `a dynamic view shows "${step}" — rewiring the relation would break the view, change both by hand`;
      }
      if (!("content" in edit)) continue;
      const unnamed = nameless.find((e) =>
        namesInRelation(edit.content, e.name),
      );
      if (unnamed) {
        return `"${unnamed.label}" is declared without an identifier, so a relation can't name it — give it one (\`name = …\`) and re-run`;
      }
    }
    return undefined;
  };

  const warnings = new Set<string>();
  const kept = fixes.filter((fix) => {
    const why = obstacle(fix);
    if (why) warnings.add(`fix ${fix.ruleId}: ${why}`);
    return why === undefined;
  });
  for (const warning of warnings) consola.warn(warning);
  return kept;
};
