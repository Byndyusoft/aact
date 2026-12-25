/**
 * Structurizr DSL generator — emits a `workspace.dsl` from a canonical
 * `Model`. Round-trip target: parse(emit(model)) === model (modulo the
 * deliberate `""` vs `undefined` divergence noted in
 * `parser/grammar.md`).
 *
 * Out of scope (deliberate, see `parser/README.md`):
 *   - Archetype compress (factoring repeated tag sets into aliases)
 *   - Opaque blocks (views / styles / configuration / branding /
 *     terminology / themes / archetypes) — we don't capture inner
 *     content on load, so we can't re-emit it
 *   - `!impliedRelationships` — the loader ignores it, so the Model does
 *     not carry it
 *   - Deployment family — out of aact's C4 scope
 *   - `extends` workspace beyond the URL string
 *   - `!include` reconstruction
 */

import type {
  Boundary,
  Element,
  Model,
  Relation,
  SourcedRelation,
} from "../../model";
import { allRelations, boundaryEnd, getElement, nestingOf } from "../../model";
import {
  inferBoundaryRole,
  inferComponentKind,
  inferKindFromTechnology,
} from "../_shared/kindHeuristics";
import type { FormatOutput, GenerateIssue } from "../types";
import type { FittedModel } from "./fitTexts";
import { fitTexts } from "./fitTexts";
import { escapeForQuotes } from "./parser/strings";
import { isPerspectiveDetail } from "./perspectives";
import { STRUCTURIZR_LOCATION_EXTERNAL } from "./types";

const INDENT = "    ";

export interface StructurizrGenerateOptions {
  /** Output filename relative to the output dir. Defaults to `workspace.dsl`. */
  readonly fileName?: string;
}

/**
 * Tags that the reference parser auto-applies on load — `Element` +
 * the kind tag (`Person` / `Software System` / `Container` /
 * `Component`) on every element, and `Relationship` on every relation.
 * Emitting them as explicit `tags "..."` would round-trip
 * to duplicated tags downstream, so strip before emit.
 */
const AUTO_ELEMENT_TAGS = new Set([
  "Element",
  "Person",
  "Software System",
  "Container",
  "Component",
  "Group",
  STRUCTURIZR_LOCATION_EXTERNAL,
]);

const AUTO_RELATION_TAGS = new Set(["Relationship"]);

const quote = (s: string): string => `"${escapeForQuotes(s)}"`;

/** Structurizr trims tags and group names, so a space that keeps `->` or a
 *  backslash at the end from being syntax changes nothing. */
const quoteTrimmed = (s: string): string =>
  quote(/^(?:->|=|\{)$/.test(s) ? `${s} ` : s);

/** `IdentifiersRegister.IDENTIFIER_PATTERN`, plus its no-leading-`-`
 *  check. */
const IDENTIFIER = /^\w[a-zA-Z0-9_-]*$/u;
/** `this` in a relationship means the enclosing element. */
const isIdentifier = (s: string): boolean =>
  IDENTIFIER.test(s) && s.toLowerCase() !== "this";

/**
 * How each Model name is written in the DSL.
 *
 * Real Structurizr only accepts `\w[a-zA-Z0-9_-]*` as an identifier,
 * so a hierarchical name like `ss.api` cannot be declared as
 * `ss.api = container …`. When every nested name is its parent's name
 * plus `.local`, the workspace is emitted with `!identifiers
 * hierarchical` and each declaration uses only its local segment —
 * loading it back yields the same `ss.api` names. Otherwise names are
 * flat: a name that is not a valid identifier is rewritten (invalid
 * characters → `_`) and de-duplicated case-insensitively, as the
 * reference register is case-insensitive.
 */
interface Identifiers {
  readonly hierarchical: boolean;
  /** Name used at the declaration site. */
  readonly declare: (name: string) => string;
  /** Name used to reference an element from a relationship. */
  readonly ref: (name: string) => string;
}

interface Naming extends Identifiers {
  readonly groupSeparator: string;
}

/**
 * @param names every declared name, synthetic scopes included.
 * @param parents each name's enclosing DSL element (groups are not
 *   part of a hierarchical identifier).
 */
const planIdentifiers = (
  names: readonly string[],
  parents: ReadonlyMap<string, string>,
): Identifiers => {
  const localOf = (name: string): string | undefined => {
    const parent = parents.get(name);
    if (parent === undefined) return name;
    return name.startsWith(`${parent}.`)
      ? name.slice(parent.length + 1)
      : undefined;
  };
  const hierarchical =
    names.some((n) => n.includes(".")) &&
    names.every((n) => {
      const local = localOf(n);
      return local !== undefined && isIdentifier(local);
    });
  if (hierarchical) {
    return {
      hierarchical,
      declare: (name) => localOf(name) ?? name,
      ref: (name) => name,
    };
  }

  const flat = new Map<string, string>();
  const taken = new Set<string>();
  const valid = names.filter((n) => isIdentifier(n));
  for (const n of valid) {
    if (taken.has(n.toLowerCase())) continue;
    flat.set(n, n);
    taken.add(n.toLowerCase());
  }
  for (const n of names) {
    if (flat.has(n)) continue;
    let base = n.replaceAll(/[^a-zA-Z0-9_-]/gu, "_");
    if (!isIdentifier(base)) base = `_${base}`;
    let candidate = base;
    let suffix = 2;
    while (taken.has(candidate.toLowerCase())) {
      candidate = `${base}_${suffix}`;
      suffix += 1;
    }
    flat.set(n, candidate);
    taken.add(candidate.toLowerCase());
  }
  const lookup = (name: string): string => flat.get(name) ?? name;
  return { hierarchical, declare: lookup, ref: lookup };
};

/**
 * Map an `Element.kind` (`Person` / `System` / `Container` /
 * `Component`) to the DSL element-kind keyword.
 */
const dslKindForElement = (kind: Element["kind"]): string => {
  switch (kind) {
    case "Person": {
      return "person";
    }
    case "System": {
      return "softwareSystem";
    }
    case "Container":
    case "ContainerDb":
    case "ContainerQueue": {
      return "container";
    }
    case "Component":
    case "ComponentDb":
    case "ComponentQueue": {
      return "component";
    }
  }
};

/** Auto-tags depend on element kind (`Container` element carries
 *  the auto `Container` tag, not `Software System`). Strip both the
 *  generic `Element` and the kind-specific tag for a given element. */
const userTagsForElement = (element: Element): readonly string[] => {
  const tags = element.tags.filter((t) => !AUTO_ELEMENT_TAGS.has(t));
  // Surface the External flag as an explicit `External` tag — the
  // loader (`json.ts:isExternal`) recognises both the location field
  // and the tag.
  return element.external ? [STRUCTURIZR_LOCATION_EXTERNAL, ...tags] : tags;
};

const userTagsForBoundary = (boundary: Boundary): readonly string[] =>
  boundary.tags.filter((t) => !AUTO_ELEMENT_TAGS.has(t));

/**
 * Strip the auto `Relationship` tag and surface user tags verbatim.
 * The `async` tag is preserved as-is — the DSL has no body-level
 * `interactionStyle` keyword, so on round-trip the loader recognises
 * the tag (`json.ts:STRUCTURIZR_TAG_ASYNC`) and maps it back to
 * `interactionStyle = "Asynchronous"` in the JSON form. Reference:
 * `STRUCTURIZR_INTERACTION_ASYNC`.
 */
const userTagsForRelation = (relation: Relation): readonly string[] =>
  relation.tags.filter((t) => !AUTO_RELATION_TAGS.has(t));

/** Split `Element` / `Boundary` properties into a regular bag (emit
 *  as `properties { ... }`) and a perspectives list (emit as
 *  `perspectives { ... }`). The `perspective.*` key prefix is the
 *  load-side convention from `json.ts:toProperties`. The `group`
 *  pseudo-property is also stripped — group membership is rendered
 *  via the structured tree, not via properties. */
interface ExtractedProperties {
  readonly regular: Readonly<Record<string, string>>;
  readonly perspectives: ReadonlyArray<{
    readonly name: string;
    readonly description: string;
    readonly value?: string;
    readonly url?: string;
  }>;
}

const extractProperties = (
  source: Readonly<Record<string, string>> | undefined,
): ExtractedProperties => {
  const regular: Record<string, string> = {};
  const perspectives: {
    name: string;
    description: string;
    value?: string;
    url?: string;
  }[] = [];
  if (!source) return { regular, perspectives };
  for (const [k, v] of Object.entries(source)) {
    if (k === "group") continue;
    if (k.startsWith("perspective.")) {
      const rest = k.slice("perspective.".length);
      if (isPerspectiveDetail(source, k)) continue;
      perspectives.push({
        name: rest,
        description: v,
        value: source[`${k}.value`],
        url: source[`${k}.url`],
      });
      continue;
    }
    regular[k] = v;
  }
  return { regular, perspectives };
};

interface BodyLineEmitter {
  description?: string;
  technology?: string;
  link?: string;
  tags: readonly string[];
  props: ExtractedProperties;
}

const emitBodyLines = (
  data: BodyLineEmitter,
  depth: number,
): readonly string[] => {
  const lines: string[] = [];
  const pad = INDENT.repeat(depth);
  const inner = INDENT.repeat(depth + 1);
  // Description on body is only needed when not already serialised as
  // a header positional. The caller decides — we just emit.
  if (data.description) {
    lines.push(`${pad}description ${quote(data.description)}`);
  }
  if (data.technology) {
    lines.push(`${pad}technology ${quote(data.technology)}`);
  }
  if (data.tags.length > 0) {
    lines.push(`${pad}tags ${quoteTrimmed(data.tags.join(","))}`);
  }
  if (data.link) {
    lines.push(`${pad}url ${quote(data.link)}`);
  }
  const regularKeys = Object.keys(data.props.regular);
  if (regularKeys.length > 0) {
    lines.push(`${pad}properties {`);
    for (const k of regularKeys) {
      lines.push(`${inner}${quote(k)} ${quote(data.props.regular[k])}`);
    }
    lines.push(`${pad}}`);
  }
  if (data.props.perspectives.length > 0) {
    lines.push(`${pad}perspectives {`);
    for (const p of data.props.perspectives) {
      const name = isIdentifier(p.name) ? p.name : quote(p.name);
      if (p.url) {
        // Only the block form has a place for the url.
        lines.push(
          `${inner}perspective ${name} {`,
          `${inner}${INDENT}description ${quote(p.description)}`,
          ...(p.value ? [`${inner}${INDENT}value ${quote(p.value)}`] : []),
          `${inner}${INDENT}url ${quote(p.url)}`,
          `${inner}}`,
        );
        continue;
      }
      const valuePart = p.value === undefined ? "" : ` ${quote(p.value)}`;
      lines.push(`${inner}${name} ${quote(p.description)}${valuePart}`);
    }
    lines.push(`${pad}}`);
  }
  return lines;
};

const CONTAINER_KINDS: ReadonlySet<Element["kind"]> = new Set([
  "Container",
  "ContainerDb",
  "ContainerQueue",
]);
const COMPONENT_KINDS: ReadonlySet<Element["kind"]> = new Set([
  "Component",
  "ComponentDb",
  "ComponentQueue",
]);

/* ------------------------------------------------------------------ */
/*  Placement — fit the Model tree into the DSL's fixed nesting        */
/* ------------------------------------------------------------------ */

/**
 * The DSL nests strictly: `model` holds people and software systems, a
 * `softwareSystem` holds containers, a `container` holds components,
 * and a component holds nothing. A `group { … }` may wrap members of
 * any of those scopes. One inside another is a single group whose name has
 * both, joined by the `structurizr.groupSeparator` of the model. Real Structurizr rejects anything
 * else, so the Model tree is first fitted into that shape:
 *
 *   - a System boundary at model level becomes a `softwareSystem`, a
 *     Container boundary inside a software system a `container`;
 *   - every other boundary (Enterprise, Component, a nested System
 *     boundary, a Container boundary inside a container) has no
 *     element form and becomes a `group` around its members;
 *   - an element declared deeper than its kind allows (a person inside
 *     a system boundary) moves up to the nearest scope that accepts it;
 *   - an element or Container boundary with no parent of the kind it
 *     needs (a container at model level) is placed in a synthesized
 *     software system / container.
 *
 * The last two change the Model and are reported through
 * `FormatOutput.issues`.
 */
type Level = 0 | 1 | 2;

const SCOPE_KEYWORD = { 1: "softwareSystem", 2: "container" } as const;

const levelOf = (kind: Element["kind"]): Level => {
  if (COMPONENT_KINDS.has(kind)) return 2;
  if (CONTAINER_KINDS.has(kind)) return 1;
  return 0;
};

type DslNode =
  | { readonly type: "element"; readonly element: Element }
  | { readonly type: "scope"; readonly scope: Scope };

interface Placed {
  readonly node: DslNode;
  /** The groups around it, outermost first. */
  readonly group: readonly string[];
  /** Declared name, unique among the scope's members. */
  readonly label: string;
}

interface Scope {
  /** Level of the members this scope holds. */
  readonly level: Level;
  readonly parent: Scope | undefined;
  /** Declared name; undefined for the model root. */
  readonly name: string | undefined;
  readonly boundary: Boundary | undefined;
  readonly label: string;
  readonly members: Placed[];
  /** Member names taken so far — the DSL requires them unique. */
  readonly labels: Set<string>;
  synthetic: Scope | undefined;
}

interface Placement {
  readonly root: Scope;
  /** Every declared name → its enclosing DSL element. */
  readonly parents: Map<string, string>;
  readonly names: string[];
  readonly moved: string[];
  readonly synthesized: string[];
  readonly flattened: string[];
  readonly renamed: string[];
}

const groupOf = (properties: Element["properties"]): string | undefined =>
  properties?.group?.trim() || undefined;

const place = (model: Model): Placement => {
  const taken = new Set(
    [...Object.keys(model.elements), ...Object.keys(model.boundaries)].map(
      (n) => n.toLowerCase(),
    ),
  );
  const freshName = (base: string): string => {
    let candidate = base;
    let suffix = 2;
    while (taken.has(candidate.toLowerCase())) {
      candidate = `${base}${suffix}`;
      suffix += 1;
    }
    taken.add(candidate.toLowerCase());
    return candidate;
  };

  const out: Placement = {
    root: {
      level: 0,
      parent: undefined,
      name: undefined,
      boundary: undefined,
      label: "",
      members: [],
      labels: new Set(),
      synthetic: undefined,
    },
    parents: new Map(),
    names: [],
    moved: [],
    synthesized: [],
    flattened: [],
    renamed: [],
  };

  /** Structurizr rejects two members of one scope with the same name
   *  (people and software systems share the model scope). */
  const uniqueLabel = (scope: Scope, wanted: string, name: string): string => {
    let label = wanted;
    let suffix = 2;
    while (scope.labels.has(label)) {
      label = `${wanted} (${suffix})`;
      suffix += 1;
    }
    if (label !== wanted) out.renamed.push(name);
    scope.labels.add(label);
    return label;
  };

  const declare = (name: string, scope: Scope): void => {
    out.names.push(name);
    if (scope.name !== undefined) out.parents.set(name, scope.name);
  };

  /** Scope that accepts members of `level`, from `scope` downwards. */
  const scopeFor = (scope: Scope, level: Level): Scope => {
    let s = scope;
    while (s.level > level && s.parent) s = s.parent;
    while (s.level < level) {
      if (!s.synthetic) {
        const next = (s.level + 1) as 1 | 2;
        const name = freshName(next === 1 ? "softwareSystem" : "container");
        const wanted =
          next === 1 ? model.workspace?.name || "Software System" : "Container";
        const synthetic: Scope = {
          level: next,
          parent: s,
          name,
          boundary: undefined,
          label: uniqueLabel(s, wanted, name),
          members: [],
          labels: new Set(),
          synthetic: undefined,
        };
        s.members.push({
          node: { type: "scope", scope: synthetic },
          group: [],
          label: synthetic.label,
        });
        declare(name, s);
        out.synthesized.push(name);
        s.synthetic = synthetic;
      }
      s = s.synthetic;
    }
    return s;
  };

  /** Group for a member: the flattened boundaries around it, then its
   *  own `group` property unless that only repeats them. */
  const effectiveGroup = (
    path: readonly string[],
    own: string | undefined,
  ): readonly string[] =>
    own === undefined || own === path.join("/") ? path : [...path, own];

  const placeElement = (
    element: Element,
    scope: Scope,
    path: readonly string[],
  ): void => {
    const level = levelOf(element.kind);
    const target = scopeFor(scope, level);
    const moved = level < scope.level;
    if (moved) out.moved.push(element.name);
    target.members.push({
      node: { type: "element", element },
      group: effectiveGroup(moved ? [] : path, groupOf(element.properties)),
      label: uniqueLabel(target, element.label, element.name),
    });
    declare(element.name, target);
  };

  const placeBoundary = (
    boundary: Boundary,
    scope: Scope,
    path: readonly string[],
  ): void => {
    const own = groupOf(boundary.properties);
    const real =
      (boundary.kind === "System" && scope.level === 0) ||
      (boundary.kind === "Container" && scope.level <= 1);
    if (!real) {
      out.flattened.push(boundary.name);
      placeChildren(boundary, scope, [
        ...effectiveGroup(path, own),
        boundary.label,
      ]);
      return;
    }
    const level = boundary.kind === "System" ? 0 : 1;
    const target = scopeFor(scope, level);
    if (target !== scope) out.moved.push(boundary.name);
    const group = effectiveGroup(target === scope ? path : [], own);
    const child: Scope = {
      level: (level + 1) as 1 | 2,
      parent: target,
      name: boundary.name,
      boundary,
      label: uniqueLabel(target, boundary.label, boundary.name),
      members: [],
      labels: new Set(),
      synthetic: undefined,
    };
    target.members.push({
      node: { type: "scope", scope: child },
      group,
      label: child.label,
    });
    declare(boundary.name, target);
    placeChildren(boundary, child, []);
  };

  const placeChildren = (
    boundary: Boundary,
    scope: Scope,
    path: readonly string[],
  ): void => {
    for (const sub of boundary.boundaryNames) {
      const child = model.boundaries[sub];
      if (child) placeBoundary(child, scope, path);
    }
    for (const en of boundary.elementNames) {
      const child = getElement(model, en);
      if (child) placeElement(child, scope, path);
    }
  };

  const nestedBoundaries = new Set(
    Object.values(model.boundaries).flatMap((b) => b.boundaryNames),
  );
  const containedElements = new Set(
    Object.values(model.boundaries).flatMap((b) => b.elementNames),
  );
  for (const root of model.rootBoundaryNames) {
    if (nestedBoundaries.has(root)) continue;
    const b = model.boundaries[root];
    if (b) placeBoundary(b, out.root, []);
  }
  for (const element of Object.values(model.elements)) {
    if (!containedElements.has(element.name)) {
      placeElement(element, out.root, []);
    }
  }
  return out;
};

/* ------------------------------------------------------------------ */
/*  Emission                                                           */
/* ------------------------------------------------------------------ */

/** The kind a loader gives the element, by its technology, name and tags. */
const readsAs = (
  element: Element,
  label: string,
  tags = element.tags,
): Element["kind"] => {
  const infer = COMPONENT_KINDS.has(element.kind)
    ? inferComponentKind
    : inferKindFromTechnology;
  return infer(
    element.technology,
    label,
    // A comma inside a tag makes it two.
    tags.flatMap((tag) => tag.split(",")),
  );
};

/**
 * The DSL has no database or queue keyword. When neither the technology nor
 * the name tells, the tag Structurizr users style cylinders by does.
 */
const kindTagFor = (element: Element, label: string): string | undefined => {
  if (readsAs(element, label) === element.kind) return undefined;
  if (element.kind.endsWith("Db")) return "Database";
  return element.kind.endsWith("Queue") ? "Queue" : undefined;
};

/** The same for a container with nested elements. */
const roleTagFor = (boundary: Boundary, label: string): string | undefined => {
  if (
    boundary.role ===
    inferBoundaryRole(boundary.technology, label, boundary.tags)
  )
    return undefined;
  if (boundary.role === "database") return "Database";
  return boundary.role === "queue" ? "Queue" : undefined;
};

/** No tag says "not a database", so these can only be reported. */
const readAsOtherKind = (members: readonly Placed[]): string[] =>
  members.flatMap(({ node, label }) => {
    if (node.type === "scope") return readAsOtherKind(node.scope.members);
    const { element } = node;
    if (!/^(?:Container|Component)/u.test(element.kind)) return [];
    const kindTag = kindTagFor(element, label);
    const tags = kindTag ? [...element.tags, kindTag] : element.tags;
    return readsAs(element, label, tags) === element.kind ? [] : [element.name];
  });

const emitElement = (
  element: Element,
  label: string,
  depth: number,
  ids: Naming,
): readonly string[] => {
  const pad = INDENT.repeat(depth);
  const id = ids.declare(element.name);
  const keyword = dslKindForElement(element.kind);
  const kindTag = kindTagFor(element, label);
  const tags = [...userTagsForElement(element), ...(kindTag ? [kindTag] : [])];
  const props = extractProperties(element.properties);
  // Container / component (and their Db/Queue specialisations) carry
  // technology; person / softwareSystem ignore it on header per the
  // reference grammar.
  const hasTechSlot =
    CONTAINER_KINDS.has(element.kind) || COMPONENT_KINDS.has(element.kind);
  const bodyLines = emitBodyLines(
    {
      description: element.description,
      technology: hasTechSlot ? element.technology : undefined,
      link: element.link,
      tags,
      props,
    },
    depth + 1,
  );
  if (bodyLines.length === 0) {
    return [`${pad}${id} = ${keyword} ${quote(label)}`];
  }
  return [
    `${pad}${id} = ${keyword} ${quote(label)} {`,
    ...bodyLines,
    `${pad}}`,
  ];
};

const emitScope = (
  scope: Scope,
  depth: number,
  ids: Naming,
): readonly string[] => {
  const pad = INDENT.repeat(depth);
  const keyword = SCOPE_KEYWORD[scope.level as 1 | 2];
  const boundary = scope.boundary;
  const isContainer = keyword === "container";
  const roleTag =
    boundary && isContainer ? roleTagFor(boundary, scope.label) : undefined;
  const bodyLines = boundary
    ? emitBodyLines(
        {
          description: boundary.description,
          technology: isContainer ? boundary.technology : undefined,
          link: boundary.link,
          tags: [
            ...userTagsForBoundary(boundary),
            ...(roleTag ? [roleTag] : []),
          ],
          props: extractProperties(boundary.properties),
        },
        depth + 1,
      )
    : [];
  return [
    `${pad}${ids.declare(scope.name as string)} = ${keyword} ${quote(scope.label)} {`,
    ...bodyLines,
    ...emitMembers(scope.members, depth + 1, ids),
    `${pad}}`,
  ];
};

const emitPlaced = (
  placed: Placed,
  depth: number,
  ids: Naming,
): readonly string[] =>
  placed.node.type === "element"
    ? emitElement(placed.node.element, placed.label, depth, ids)
    : emitScope(placed.node.scope, depth, ids);

/** Ungrouped members first, then one `group { … }` per group name in
 *  order of first appearance. */
const emitMembers = (
  members: readonly Placed[],
  depth: number,
  ids: Naming,
): readonly string[] => {
  const pad = INDENT.repeat(depth);
  const lines: string[] = [];
  const groups = new Map<string, Placed[]>();
  for (const m of members) {
    if (m.group.length === 0) {
      lines.push(...emitPlaced(m, depth, ids));
      continue;
    }
    const name = m.group.join(ids.groupSeparator);
    const list = groups.get(name) ?? [];
    list.push(m);
    groups.set(name, list);
  }
  for (const [name, placed] of groups) {
    lines.push(`${pad}group ${quoteTrimmed(name)} {`);
    for (const m of placed) lines.push(...emitPlaced(m, depth + 1, ids));
    lines.push(`${pad}}`);
  }
  return lines;
};

const groupsIn = (members: readonly Placed[]): (readonly string[])[] =>
  members.flatMap(({ node, group }) => [
    group,
    ...(node.type === "scope" ? groupsIn(node.scope.members) : []),
  ]);

/** One that no group name has. */
const separatorFor = (names: readonly string[]): string => {
  const isFree = (separator: string): boolean =>
    names.every((name) => !name.includes(separator));
  const known = ["/", "|", ">", "~"].find((s) => isFree(s));
  if (known) return known;
  let longer = "//";
  while (!isFree(longer)) longer += "/";
  return longer;
};

const emitRelation = (
  fromName: string,
  relation: Relation,
  depth: number,
  ids: Naming,
): readonly string[] => {
  const pad = INDENT.repeat(depth);
  const tags = userTagsForRelation(relation);
  const hasDescription = relation.description !== undefined;
  const hasTechnology = relation.technology !== undefined;
  const hasTags = tags.length > 0;
  // Positionals are positional — to set technology we must fill
  // description; to set tags we must fill description + technology.
  // Empty string is a valid placeholder per `ContainerParser.GRAMMAR`
  // — the reference parser tokenises an empty string slot identically.
  const description = hasDescription || hasTechnology || hasTags;
  const technology = hasTechnology || hasTags;
  const parts = [
    ids.ref(fromName),
    "->",
    ids.ref(relation.to),
    ...(description ? [quote(relation.description ?? "")] : []),
    ...(technology ? [quote(relation.technology ?? "")] : []),
    ...(hasTags ? [quoteTrimmed(tags.join(","))] : []),
  ];
  const head = `${pad}${parts.join(" ")}`;
  // `url`, `properties` and `perspectives` only exist as body
  // statements on a relationship.
  const body = emitBodyLines(
    {
      link: relation.link,
      tags: [],
      props: extractProperties(relation.properties),
    },
    depth + 1,
  );
  return body.length === 0 ? [head] : [`${head} {`, ...body, `${pad}}`];
};

const issue = (
  code: string,
  message: string,
  subjects: readonly string[],
): GenerateIssue => ({
  source: "structurizr",
  code,
  message: `${message}: ${subjects.join(", ")}`,
  subjects,
});

const textsIssue = (changed: FittedModel["changed"]): GenerateIssue => {
  const why = [...changed].map(
    ([subject, reasons]) => `${subject} (${reasons.join("; ")})`,
  );
  return {
    source: "structurizr",
    code: "texts-changed",
    message: `Structurizr DSL cannot hold some texts as they are; the nearest ones are written: ${why.join(", ")}`,
    subjects: [...changed.keys()],
  };
};

const placementIssues = (p: Placement): readonly GenerateIssue[] => [
  ...(p.flattened.length > 0
    ? [
        issue(
          "boundaries-flattened",
          "Structurizr DSL has no element for these boundaries at their position; emitted as groups",
          p.flattened,
        ),
      ]
    : []),
  ...(p.moved.length > 0
    ? [
        issue(
          "elements-moved",
          "Structurizr DSL does not allow these at their nesting level; moved to the nearest scope that does",
          p.moved,
        ),
      ]
    : []),
  ...(p.synthesized.length > 0
    ? [
        issue(
          "scopes-synthesized",
          "Containers need a software system and components a container; synthesized",
          p.synthesized,
        ),
      ]
    : []),
  ...(p.renamed.length > 0
    ? [
        issue(
          "labels-renamed",
          "Structurizr DSL requires unique names within a scope; renamed with a numeric suffix",
          p.renamed,
        ),
      ]
    : []),
];

/** What has a comma in a tag, by name or `from -> to`. */
const withSplitTags = (model: Model): string[] => {
  const isSplit = ({ tags }: { readonly tags: readonly string[] }): boolean =>
    tags.some((tag) => tag.includes(","));
  return [
    ...[...Object.values(model.elements), ...Object.values(model.boundaries)]
      .filter((e) => isSplit(e))
      .map((e) => e.name),
    ...allRelations(model)
      .filter(({ relation }) => isSplit(relation))
      .map(({ from, relation }) => `${from.name} -> ${relation.to}`),
  ];
};

export const generate = (
  source: Model,
  options?: StructurizrGenerateOptions,
): FormatOutput => {
  const { model, changed } = fitTexts(source);
  const ws = model.workspace;
  // workspace header — name / description positionals + optional `extends`.
  // Positionals are positional: if description is set without name, emit
  // `""` placeholder so the keyword position stays consistent.
  const wsHeader = [
    "workspace",
    ...(ws?.name ? [quote(ws.name)] : []),
    ...(ws?.description
      ? [ws?.name ? quote(ws.description) : `"" ${quote(ws.description)}`]
      : []),
    ...(ws?.extendsTarget ? ["extends", quote(ws.extendsTarget)] : []),
  ].join(" ");

  const placement = place(model);
  const groups = groupsIn(placement.root.members);
  const ids: Naming = {
    ...planIdentifiers(placement.names, placement.parents),
    groupSeparator: separatorFor(groups.flat()),
  };
  // Relationships at model scope. Reference accepts cross-scope
  // relations as long as both endpoints are declared and rejects a
  // second one with the same description between the same pair.
  const dropped: string[] = [];
  const seen = new Set<string>();
  const names = new Set(placement.names);
  const declared = (name: string): boolean => names.has(name);
  // Those of systems and containers with nested elements go first, the
  // outermost ones leading: every relation makes Structurizr add implied
  // ones between the parents, and one written after that is rejected as
  // a duplicate.
  const { ancestorsOf } = nestingOf(model);
  const isUpper = (r: SourcedRelation): boolean =>
    Boolean(
      boundaryEnd(model, r.from.name) ?? boundaryEnd(model, r.relation.to),
    );
  const depth = (r: SourcedRelation): number =>
    ancestorsOf(r.from.name).length + ancestorsOf(r.relation.to).length;
  const all = allRelations(model);
  const relationLines = [
    ...all.filter((r) => isUpper(r)).toSorted((x, y) => depth(x) - depth(y)),
    ...all.filter((r) => !isUpper(r)),
  ].flatMap(({ from, relation: r }) => {
    const key = JSON.stringify([from.name, r.to, r.description ?? ""]);
    if (!declared(from.name) || !declared(r.to) || seen.has(key)) {
      dropped.push(`${from.name} -> ${r.to}`);
      return [];
    }
    seen.add(key);
    return emitRelation(from.name, r, 2, ids);
  });

  const content = [
    `${wsHeader} {`,
    "",
    ...(ids.hierarchical ? [`${INDENT}!identifiers hierarchical`, ""] : []),
    `${INDENT}model {`,
    // Without it Structurizr shows nested groups as one with a long name.
    ...(groups.some((path) => path.length > 1)
      ? emitBodyLines(
          {
            tags: [],
            props: extractProperties({
              "structurizr.groupSeparator": ids.groupSeparator,
            }),
          },
          2,
        )
      : []),
    ...emitMembers(placement.root.members, 2, ids),
    ...(relationLines.length > 0 ? ["", ...relationLines] : []),
    `${INDENT}}`,
    "",
    `}`,
    "",
  ].join("\n");

  const splitTags = withSplitTags(model);
  const misread = readAsOtherKind(placement.root.members);
  const issues = [
    ...placementIssues(placement),
    ...(misread.length > 0
      ? [
          issue(
            "kinds-ambiguous",
            "Structurizr DSL has no keyword for databases and queues; by their technology, name or tags these read back as another kind",
            misread,
          ),
        ]
      : []),
    ...(changed.size > 0 ? [textsIssue(changed)] : []),
    ...(splitTags.length > 0
      ? [
          issue(
            "tags-split",
            "Structurizr DSL separates tags with commas; a tag that contains one reads back as several",
            splitTags,
          ),
        ]
      : []),
    ...(dropped.length > 0
      ? [
          issue(
            "relations-dropped",
            "Structurizr DSL rejects relations to undeclared elements and repeated relations with the same description; not emitted",
            dropped,
          ),
        ]
      : []),
  ];
  return {
    files: [{ path: options?.fileName ?? "workspace.dsl", content }],
    ...(issues.length > 0 ? { issues } : {}),
  };
};
