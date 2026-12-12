import type { Boundary, Element, Model } from "../../model";
import { getBoundary, getElement } from "../../model";
import { boundaryMacroName, c4MacroName } from "../_shared/c4Mapping";
import type { FormatOutput } from "../types";
import { IDENTIFIER_PART_CHARS, IDENTIFIER_START_CHARS } from "./parser/tokens";
import { quotePlantumlArg, quotePlantumlText } from "./strings";

export interface PlantumlGenerateOptions {
  /** Если задано — все root boundaries оборачиваются в outer Boundary с этим label. */
  readonly boundaryLabel?: string;
}

/**
 * C4-PlantUML stdlib container/component signature:
 *   Container(alias, label, ?techn, ?descr, ?sprite, ?tags, ?link)
 *
 * Context (Person/System) variants:
 *   System(alias, label, ?descr, ?sprite, ?tags, ?link)   // no techn slot
 *
 * Generator выдает positional args для core (alias/label/techn/descr) и
 * named args ($tags=, $sprite=, $link=) для optional metadata — meta
 * сохраняется через loader без потерь.
 */
const isContextKind = (kind: Element["kind"]): boolean =>
  kind === "Person" || kind === "System";

const IDENTIFIER_RE = new RegExp(
  `^[${IDENTIFIER_START_CHARS}][${IDENTIFIER_PART_CHARS}]*$`,
);
const NON_PART_CHAR_RE = new RegExp(`[^${IDENTIFIER_PART_CHARS}]`, "g");
const START_CHAR_RE = new RegExp(`^[${IDENTIFIER_START_CHARS}]`);

/**
 * C4-PlantUML aliases are identifiers — no hyphens or dots, though
 * Unicode letters are fine. Model names from other formats
 * (Structurizr / kubernetes allow `orders-repo`) would emit an alias
 * the PlantUML parser rejects, so normalise to a safe identifier: the
 * same character classes the lexer accepts, a leading `_` when the
 * name starts with a digit.
 */
const sanitizeAlias = (name: string): string => {
  const replaced = name.replaceAll(NON_PART_CHAR_RE, "_");
  return START_CHAR_RE.test(replaced) ? replaced : `_${replaced}`;
};

/**
 * Alias for every element and boundary name. Elements and boundaries
 * share PlantUML's alias namespace, so the map is built over both:
 * names that already are identifiers keep themselves, the rest are
 * sanitised and get a `_2`, `_3`, … suffix when that collides
 * (`orders-api` next to `orders_api`). Names are visited in sorted
 * order so the result does not depend on model iteration order.
 */
const buildAliases = (
  model: Model,
  reserved: readonly string[],
): ReadonlyMap<string, string> => {
  const names = [
    ...new Set([
      ...Object.keys(model.elements),
      ...Object.keys(model.boundaries),
    ]),
  ].toSorted((a, b) => a.localeCompare(b));
  const aliases = new Map<string, string>();
  const taken = new Set<string>(reserved);
  for (const name of names) {
    if (IDENTIFIER_RE.test(name) && !taken.has(name)) {
      aliases.set(name, name);
      taken.add(name);
    }
  }
  for (const name of names) {
    if (aliases.has(name)) continue;
    const base = sanitizeAlias(name);
    let alias = base;
    let suffix = 2;
    while (taken.has(alias)) {
      alias = `${base}_${suffix}`;
      suffix++;
    }
    aliases.set(name, alias);
    taken.add(alias);
  }
  return aliases;
};

/** Wrapper-boundary alias used by `boundaryLabel`. */
const PROJECT_ALIAS = "project";

type AliasOf = (name: string) => string;

/**
 * `AddProperty` prefix lines that the C4-PlantUML stdlib attaches to
 * the next macro call. Emit one per `Element.properties` /
 * `Relation.properties` entry so the round-trip through `aact diff`
 * stays stable for diagrams using the property table protocol.
 *
 * The default `SetPropertyHeader("Property", "Value")` is implicit on
 * the stdlib side, so we don't emit it explicitly — the parser also
 * ignores headers and only records key=value rows.
 */
const renderPropertyLines = (
  properties: Element["properties"] | undefined,
): readonly string[] =>
  properties
    ? Object.entries(properties).map(
        ([k, v]) =>
          `AddProperty(${quotePlantumlText(k)}, ${quotePlantumlText(v)})`,
      )
    : [];

const renderElement = (element: Element, aliasOf: AliasOf): string => {
  const macro = c4MacroName(element.kind, element.external);
  const parts: string[] = [
    aliasOf(element.name),
    quotePlantumlText(element.label),
  ];

  if (isContextKind(element.kind)) {
    // Person/System: alias, label, descr (no techn)
    if (element.description) parts.push(quotePlantumlText(element.description));
  } else {
    // Container/Component family: alias, label, techn, descr
    if (element.technology) parts.push(quotePlantumlText(element.technology));
    else if (element.description) parts.push('""'); // pad techn slot
    if (element.description) parts.push(quotePlantumlText(element.description));
  }

  const named: string[] = [];
  if (element.sprite) named.push(`$sprite=${quotePlantumlArg(element.sprite)}`);
  if (element.tags.length > 0)
    named.push(`$tags=${quotePlantumlText(element.tags.join("+"))}`);
  if (element.link) named.push(`$link=${quotePlantumlArg(element.link)}`);

  return `${macro}(${[...parts, ...named].join(", ")})`;
};

const renderBoundary = (
  model: Model,
  boundary: Boundary,
  indent: string,
  aliasOf: AliasOf,
): string => {
  const inner = indent + "  ";
  const macro = boundaryMacroName(boundary.kind);
  const childBoundaries = boundary.boundaryNames
    .map((name) => getBoundary(model, name))
    .filter((b): b is Boundary => b !== undefined)
    .map((b) => renderBoundary(model, b, inner, aliasOf));
  const childContainers = boundary.elementNames
    .map((name) => getElement(model, name))
    .filter((c): c is Element => c !== undefined)
    .flatMap((c) => [
      ...renderPropertyLines(c.properties).map((p) => `${inner}${p}`),
      `${inner}${renderElement(c, aliasOf)}`,
    ]);

  // Boundary signature: Boundary(alias, label, ?type, ?tags, ?link)
  const parts: string[] = [
    aliasOf(boundary.name),
    quotePlantumlText(boundary.label),
  ];
  const named: string[] = [];
  if (boundary.tags.length > 0)
    named.push(`$tags=${quotePlantumlText(boundary.tags.join("+"))}`);
  if (boundary.link) named.push(`$link=${quotePlantumlArg(boundary.link)}`);

  return [
    `${indent}${macro}(${[...parts, ...named].join(", ")}) {`,
    ...childBoundaries,
    ...childContainers,
    `${indent}}`,
  ].join("\n");
};

/**
 * C4-PlantUML stdlib relation signature:
 *   Rel(from, to, label, ?techn, ?descr, ?sprite, ?tags, ?link)
 */
const renderRelation = (
  from: string,
  relation: Element["relations"][number],
  aliasOf: AliasOf,
): string => {
  const label = relation.description ?? "";
  const parts: string[] = [
    aliasOf(from),
    aliasOf(relation.to),
    quotePlantumlText(label),
  ];
  if (relation.technology) parts.push(quotePlantumlText(relation.technology));

  const named: string[] = [];
  if (relation.sprite)
    named.push(`$sprite=${quotePlantumlArg(relation.sprite)}`);
  if (relation.tags.length > 0)
    named.push(`$tags=${quotePlantumlText(relation.tags.join("+"))}`);
  if (relation.link) named.push(`$link=${quotePlantumlArg(relation.link)}`);

  return `Rel(${[...parts, ...named].join(", ")})`;
};

const collectBoundedContainerNames = (model: Model): Set<string> => {
  const names = new Set<string>();
  const visit = (boundary: Boundary): void => {
    for (const n of boundary.elementNames) names.add(n);
    for (const child of boundary.boundaryNames) {
      const b = getBoundary(model, child);
      if (b) visit(b);
    }
  };
  for (const root of model.rootBoundaryNames) {
    const b = getBoundary(model, root);
    if (b) visit(b);
  }
  return names;
};

const renderBody = (
  model: Model,
  standaloneContainers: readonly Element[],
  boundaryLabel: string | undefined,
  aliasOf: AliasOf,
): readonly string[] => {
  const rootBoundaries = model.rootBoundaryNames
    .map((n) => getBoundary(model, n))
    .filter((b): b is Boundary => b !== undefined);

  if (boundaryLabel) {
    return [
      `Boundary(${PROJECT_ALIAS}, ${quotePlantumlText(boundaryLabel)}) {`,
      ...rootBoundaries.map((b) => renderBoundary(model, b, "  ", aliasOf)),
      ...standaloneContainers.flatMap((c) => [
        ...renderPropertyLines(c.properties).map((p) => `  ${p}`),
        `  ${renderElement(c, aliasOf)}`,
      ]),
      `}`,
    ];
  }
  return [
    ...rootBoundaries.map((b) => renderBoundary(model, b, "", aliasOf)),
    ...standaloneContainers.flatMap((c) => [
      ...renderPropertyLines(c.properties),
      renderElement(c, aliasOf),
    ]),
  ];
};

export const generate = (
  model: Model,
  options?: PlantumlGenerateOptions,
): FormatOutput => {
  const aliases = buildAliases(
    model,
    options?.boundaryLabel ? [PROJECT_ALIAS] : [],
  );
  const aliasOf: AliasOf = (name) => aliases.get(name) ?? sanitizeAlias(name);
  const boundedNames = collectBoundedContainerNames(model);
  const standalone = Object.values(model.elements).filter(
    (c) => !boundedNames.has(c.name),
  );

  const relations = Object.values(model.elements).flatMap((element) =>
    element.relations.flatMap((rel) => [
      ...renderPropertyLines(rel.properties),
      renderRelation(element.name, rel, aliasOf),
    ]),
  );

  const content = [
    `@startuml`,
    `!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml`,
    `LAYOUT_WITH_LEGEND()`,
    `AddRelTag("async", $lineStyle = DottedLine())`,
    "",
    ...renderBody(model, standalone, options?.boundaryLabel, aliasOf),
    "",
    ...relations,
    "@enduml",
  ].join("\n");

  return {
    files: [{ path: "architecture.puml", content }],
  };
};
