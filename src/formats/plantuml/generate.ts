import type { Boundary, Element, Model } from "../../model";
import { allRelations, getBoundary, getElement } from "../../model";
import { boundaryMacroName, c4MacroName } from "../_shared/c4Mapping";
import { boundaryRoleByName } from "../_shared/kindHeuristics";
import type { FormatOutput, GenerateIssue } from "../types";
import { IDENTIFIER_PART_CHARS, IDENTIFIER_START_CHARS } from "./parser/tokens";
import { quotePlantumlArg, quotePlantumlText } from "./strings";
import { isContextKind } from "./syntax";

export interface PlantumlGenerateOptions {
  /** Если задано — все root boundaries оборачиваются в outer Boundary с этим label. */
  readonly boundaryLabel?: string;
}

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
    ? Object.entries(properties)
        .filter(([k]) => !MACRO_ARG_PROPERTIES.has(k))
        .map(
          ([k, v]) =>
            `AddProperty(${quotePlantumlText(k)}, ${quotePlantumlText(v)})`,
        )
    : [];

/** `+` separates tags and has no escape: inside one it is written as `_`. */
const writtenTag = (tag: string): string => tag.replaceAll("+", "_");
const renderTags = (tags: readonly string[]): string =>
  quotePlantumlText(tags.map((tag) => writtenTag(tag)).join("+"));

/**
 * Properties the loader records for macro details the Model has no
 * field for — the `SystemDb` / `SystemQueue` shape and a relation's
 * `$descr`. They are written back as the macro / argument, not as an
 * `AddProperty` row.
 */
const MACRO_PROPERTY = "plantuml.macro";
const DESCR_PROPERTY = "plantuml.descr";
const MACRO_ARG_PROPERTIES = new Set([MACRO_PROPERTY, DESCR_PROPERTY]);
const SYSTEM_SHAPE_MACROS = new Set([
  "SystemDb",
  "SystemDb_Ext",
  "SystemQueue",
  "SystemQueue_Ext",
]);

const macroFor = (element: Element): string => {
  const recorded = element.properties?.[MACRO_PROPERTY];
  if (element.kind === "System" && recorded !== undefined) {
    const base = recorded.replace(/_Ext$/u, "");
    const macro = element.external ? `${base}_Ext` : base;
    if (SYSTEM_SHAPE_MACROS.has(macro)) return macro;
  }
  return c4MacroName(element.kind, element.external);
};

/**
 * C4-PlantUML stdlib container/component signature:
 *   Container(alias, label, ?techn, ?descr, ?sprite, ?tags, ?link)
 *
 * Context (Person/System) variants:
 *   System(alias, label, ?descr, ?sprite, ?tags, ?link, ?type)
 *   — technology goes into `$type`
 *
 * Generator выдает positional args для core (alias/label/techn/descr) и
 * named args ($tags=, $sprite=, $link=) для optional metadata — meta
 * сохраняется через loader без потерь.
 */
const renderElement = (element: Element, aliasOf: AliasOf): string => {
  const macro = macroFor(element);
  const parts: string[] = [
    aliasOf(element.name),
    quotePlantumlText(element.label),
  ];

  if (isContextKind(element.kind)) {
    // Person/System: alias, label, descr
    if (element.description) parts.push(quotePlantumlText(element.description));
  } else {
    // Container/Component family: alias, label, techn, descr
    if (element.technology) parts.push(quotePlantumlText(element.technology));
    else if (element.description) parts.push('""'); // pad techn slot
    if (element.description) parts.push(quotePlantumlText(element.description));
  }

  const named: string[] = [];
  if (element.sprite) named.push(`$sprite=${quotePlantumlArg(element.sprite)}`);
  if (element.tags.length > 0) named.push(`$tags=${renderTags(element.tags)}`);
  if (element.link) named.push(`$link=${quotePlantumlArg(element.link)}`);
  if (isContextKind(element.kind) && element.technology)
    named.push(`$type=${quotePlantumlText(element.technology)}`);

  return `${macro}(${[...parts, ...named].join(", ")})`;
};

/** A database or a queue whose name does not say so. */
const hasOwnRole = ({ role, label, name, tags }: Boundary): boolean =>
  role !== undefined && boundaryRoleByName(label, name, tags) !== role;

/**
 * The element whose macro, with a body, holds what the `*_Boundary` macros
 * have no argument for: `ContainerDb(orders, "Orders", "PostgreSQL") {`.
 * An empty body would make it a plain element again.
 */
const boundaryAsElement = (boundary: Boundary): Element | undefined => {
  const { role, technology, kind, properties } = boundary;
  const macro = properties?.[MACRO_PROPERTY];
  const store = kind === "System" ? undefined : role;
  const suffix = store === "database" ? "Db" : "Queue";
  if (!technology && !macro && !(store && hasOwnRole(boundary)))
    return undefined;
  if (kind === "Enterprise") return undefined;
  if (boundary.elementNames.length + boundary.boundaryNames.length === 0)
    return undefined;
  const { name, label, description = "", tags, link } = boundary;
  const plainKind = macro?.startsWith("Person") ? "Person" : kind;
  return {
    name,
    label,
    kind: store ? `${kind as "Container"}${suffix}` : plainKind,
    external: macro?.endsWith("_Ext") ?? false,
    description,
    technology,
    tags,
    link,
    relations: [],
    properties,
  };
};

/** Without a macro for its role, a container gets a tag that tells it. */
const roleTags = (boundary: Boundary): string[] =>
  boundary.kind === "Container" && hasOwnRole(boundary)
    ? [boundary.role === "database" ? "Database" : "Queue"]
    : [];

/** What of a boundary neither form of it holds. */
const lostDetails = (boundary: Boundary): string => {
  const { role, technology, kind } = boundary;
  const asElement = boundaryAsElement(boundary) !== undefined;
  const [tag] = roleTags(boundary);
  const instead = tag ? ` (the tag \`${tag}\` instead)` : "";
  const roleHeld = asElement && kind !== "System";
  return [
    ...(technology && !asElement ? [`technology \`${technology}\``] : []),
    ...(hasOwnRole(boundary) && !roleHeld
      ? [`role \`${role}\`${instead}`]
      : []),
  ].join(", ");
};

const renderBoundary = (
  model: Model,
  boundary: Boundary,
  indent: string,
  aliasOf: AliasOf,
): string => {
  const inner = indent + "  ";
  // C4-PlantUML has no `Component_Boundary`; the generic `Boundary`
  // with `$type="Component"` is what the loader reads back as one.
  const generic = boundary.kind === "Component";
  const macro = generic ? "Boundary" : boundaryMacroName(boundary.kind);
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

  const content = [...childBoundaries, ...childContainers, `${indent}}`];
  const element = boundaryAsElement(boundary);
  if (element) {
    return [
      ...renderPropertyLines(boundary.properties).map((p) => `${indent}${p}`),
      `${indent}${renderElement(element, aliasOf)} {`,
      ...content,
    ].join("\n");
  }

  // Boundary signature: Boundary(alias, label, ?type, ?tags, ?link, ?descr)
  const parts: string[] = [
    aliasOf(boundary.name),
    quotePlantumlText(boundary.label),
  ];
  const named: string[] = [];
  if (generic) named.push(`$type="Component"`);
  const tags = [...boundary.tags, ...roleTags(boundary)];
  if (tags.length > 0) named.push(`$tags=${renderTags(tags)}`);
  if (boundary.link) named.push(`$link=${quotePlantumlArg(boundary.link)}`);
  if (boundary.description)
    named.push(`$descr=${quotePlantumlText(boundary.description)}`);

  return [
    `${indent}${macro}(${[...parts, ...named].join(", ")}) {`,
    ...content,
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
  const descr = relation.properties?.[DESCR_PROPERTY];
  if (descr) named.push(`$descr=${quotePlantumlText(descr)}`);
  if (relation.sprite)
    named.push(`$sprite=${quotePlantumlArg(relation.sprite)}`);
  if (relation.tags.length > 0)
    named.push(`$tags=${renderTags(relation.tags)}`);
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

  const relations = allRelations(model).flatMap(({ from, relation }) => [
    ...renderPropertyLines(relation.properties),
    renderRelation(from.name, relation, aliasOf),
  ]);

  const content = [
    `@startuml`,
    `!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/${stdlibFile(model)}.puml`,
    `LAYOUT_WITH_LEGEND()`,
    `AddRelTag("async", $lineStyle = DottedLine())`,
    "",
    ...renderBody(model, standalone, options?.boundaryLabel, aliasOf),
    "",
    ...relations,
    "@enduml",
  ].join("\n");

  const issues = collectIssues(model);
  return {
    files: [{ path: "architecture.puml", content }],
    ...(issues.length > 0 ? { issues } : {}),
  };
};

/**
 * The narrowest C4-PlantUML file that defines every macro used:
 * `C4_Context` has people, systems and the System / Enterprise
 * boundaries, `C4_Container` adds containers and `Container_Boundary`,
 * `C4_Component` adds components.
 */
const stdlibFile = (model: Model): string => {
  const elements = Object.values(model.elements);
  const boundaries = Object.values(model.boundaries);
  if (
    elements.some((e) => e.kind.startsWith("Component")) ||
    boundaries.some((b) => b.kind === "Component")
  ) {
    return "C4_Component";
  }
  if (
    elements.some((e) => e.kind.startsWith("Container")) ||
    boundaries.some((b) => b.kind === "Container")
  ) {
    return "C4_Container";
  }
  return "C4_Context";
};

/** What the output does not show as it is in the model. C4-PlantUML
 *  boundaries take no property table — `AddProperty` before one is printed
 *  under the next element instead. */
const collectIssues = (model: Model): readonly GenerateIssue[] => {
  const withProperties = Object.values(model.boundaries)
    .filter(
      (b) =>
        Object.keys(b.properties ?? {}).length > 0 && !boundaryAsElement(b),
    )
    .map((b) => b.name)
    .toSorted((a, b) => a.localeCompare(b));
  const undescribed = Object.values(model.boundaries)
    .map((b) => ({ subject: b.name, lost: lostDetails(b) }))
    .filter(({ lost }) => lost !== "")
    .toSorted((a, b) => a.subject.localeCompare(b.subject));
  const lost = undescribed.map((b) => `${b.subject}: ${b.lost}`);
  const retagged = [
    ...[
      ...Object.values(model.elements),
      ...Object.values(model.boundaries),
    ].map(({ name, tags }) => ({ subject: name, tags })),
    ...allRelations(model).map(({ from, relation }) => ({
      subject: `${from.name} -> ${relation.to}`,
      tags: relation.tags,
    })),
  ]
    .map(({ subject, tags }) => ({
      subject,
      changes: tags
        .filter((tag) => tag.includes("+"))
        .map((tag) => `\`${tag}\` as \`${writtenTag(tag)}\``)
        .join(", "),
    }))
    .filter(({ changes }) => changes !== "")
    .toSorted((a, b) => a.subject.localeCompare(b.subject));
  const written = retagged.map(
    ({ subject, changes }) => `${subject} (${changes})`,
  );
  return [
    ...(withProperties.length > 0
      ? [
          {
            source: "plantuml",
            code: "boundary-properties-dropped",
            message: `C4-PlantUML boundaries have no property table; properties not emitted for: ${withProperties.join(", ")}`,
            subjects: withProperties,
          },
        ]
      : []),
    ...(undescribed.length > 0
      ? [
          {
            source: "plantuml",
            code: "boundary-details-dropped",
            message: `C4-PlantUML has no place for these on the boundary, not emitted: ${lost.join("; ")}`,
            subjects: undescribed.map(({ subject }) => subject),
          },
        ]
      : []),
    ...(retagged.length > 0
      ? [
          {
            source: "plantuml",
            code: "tags-renamed",
            message: `C4-PlantUML separates tags with \`+\`, so it cannot be part of one; tags written differently for: ${written.join(", ")}`,
            subjects: retagged.map(({ subject }) => subject),
          },
        ]
      : []),
  ];
};
