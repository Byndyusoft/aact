/**
 * C4-PlantUML AST → `Model` lowerer.
 *
 * Walks the typed `FileNode` produced by `visitor.ts` and emits a
 * fully-populated `Model` (containers, boundaries, root boundary
 * names) plus a list of `ModelIssue`s. Anchors every Model node to a
 * `SourceLocation` carried from the AST `range` field, so downstream
 * diagnostics, terminal OSC8 links, and AST-based fixes resolve to
 * the user's original `.puml` bytes.
 *
 * Responsibilities (mapped from grammar.md §1.x):
 *
 *   - Element macros → `Container`. Disambiguates Context family
 *     (`Person`/`System`/…) from Container/Component family by
 *     positional layout — Context macros lack a `$techn` slot;
 *     `$type` on Context carries technology instead.
 *   - Boundary macros → `Boundary`, with `kind` decoded from the
 *     macro name (or `$type` for generic `Boundary`). Children are
 *     collected from the nested statement list.
 *   - Relation macros → `Relation` entries pushed onto the source
 *     container's `relations[]`. Handles:
 *       * `Rel_Back*` swap (semantically `Rel(to, from)`)
 *       * `BiRel*` expansion to TWO Relation entries (one per
 *         direction)
 *       * `RelIndex*` first positional → `Relation.order`
 *       * `$index=` named arg on plain `Rel` → `Relation.order`
 *       * `$tags` / `$link` / `$sprite` named args
 *   - Layout macros → ignored (no Model effect).
 *   - Multiple diagrams → only the first reaches us (preParse stripped
 *     the rest and emitted an info-issue).
 *
 * Out of scope here (handled elsewhere or deliberately not modelled):
 *   - `LAYOUT_*`/`HIDE_*`/`SHOW_*` and other opaque macros —
 *     pre-stripped before lex.
 *   - `Deployment_Node`/`Node` blocks — pre-stripped with info-issue.
 *   - `!include`/`!define`/…  preprocessor — pre-stripped before lex.
 *   - PlantUML native syntax — pre-stripped before lex.
 */

import type {
  Boundary,
  BoundaryKind,
  Element,
  ModelIssue,
  Relation,
  SourceLocation,
} from "../../../model";
import { buildModel } from "../../../model";
import { parseBoundaryMacro, parseC4MacroKind } from "../../_shared/c4Mapping";
import { boundaryRoleByName } from "../../_shared/kindHeuristics";
import { parsePlantumlTags } from "../../_shared/tags";
import type { LoadResult } from "../../types";
import { bindArguments, macroParams } from "../macros";
import type {
  ArgumentValue,
  BoundaryMacro,
  DiagramStatement,
  ElementMacro,
  FileNode,
  RelationMacro,
} from "./ast";
import type { SimpleConstants } from "./preParse";
import { evaluateConcat } from "./preParse";

// ── Argument-extraction helpers ─────────────────────────────────────

/**
 * String view of an argument value. StringLiteral → unescaped value;
 * bare identifier → identifier text; FunctionCallValue → undefined
 * (toModel handles function calls case-by-case where they carry
 * Model semantics, e.g. `Index()`).
 */
const argString = (
  value: ArgumentValue | undefined,
  constants: SimpleConstants,
): string | undefined => {
  if (!value) return undefined;
  if (value.kind === "string") return value.value;
  if (value.kind === "bareToken") {
    return (
      constants.get(value.value) ??
      evaluateConcat(value.value, constants) ??
      value.value
    );
  }
  return undefined;
};

/** The calls that declare something. */
type ModelMacro = ElementMacro | BoundaryMacro | RelationMacro;

const boundArgs = (macro: ModelMacro): Map<string, ArgumentValue> => {
  const named = macro.namedArgs.map((a) => [a.name, a.value] as const);
  if (macro.kind === "relationMacro" && macro.indexPositional) {
    named.push(["e_index", macro.indexPositional]);
  }
  // The visitor has taken the arrow off the generic `Rel_`.
  const name = macro.macroName === "Rel_" ? "Rel" : macro.macroName;
  return bindArguments(macroParams(name), macro.positionals, named);
};

/** Reads an argument of `macro` by parameter name. */
const argReader = (
  macro: ModelMacro,
  constants: SimpleConstants,
): ((param: string) => string | undefined) => {
  const args = boundArgs(macro);
  return (param) => argString(args.get(param), constants);
};

/**
 * `$index=` value coercion. Accepts `$index=3` (bare), `$index="3"`
 * (quoted), or `$index=Index()` (sentinel call meaning "use diagram-
 * level auto-increment"). Returns `undefined` for non-numeric or
 * `Index()` — `Index()` is a presentation-only auto-numbering hint
 * and carries no architectural meaning we can persist in the Model.
 *
 * Reference: `C4_Dynamic.puml:39-72` re-declares `Rel` to add
 * `$index=""`; `Index()` is a helper that returns an incrementing
 * counter at PUML render time.
 */
const coerceOrder = (
  value: ArgumentValue | undefined,
  constants: SimpleConstants,
): number | undefined => {
  if (!value) return undefined;
  if (value.kind === "functionCallValue") return undefined; // `Index()`
  const s = argString(value, constants);
  if (s === undefined) return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};

// ── Element family layout ──────────────────────────────────────────

const CONTEXT_FAMILY: ReadonlySet<string> = new Set([
  "Person",
  "Person_Ext",
  "System",
  "SystemDb",
  "SystemQueue",
  "System_Ext",
  "SystemDb_Ext",
  "SystemQueue_Ext",
]);

// ── Builders ────────────────────────────────────────────────────────

const buildElement = (
  macro: ElementMacro,
  constants: SimpleConstants,
  isInExternal: boolean,
): Element | undefined => {
  const kindInfo = parseC4MacroKind(macro.macroName);
  if (!kindInfo) return undefined;
  const read = argReader(macro, constants);

  const alias = read("alias");
  if (!alias) return undefined; // malformed

  return {
    name: alias,
    label: read("label") ?? "",
    kind: kindInfo.kind,
    external: kindInfo.external || isInExternal,
    description: read("descr") ?? "",
    technology: read(CONTEXT_FAMILY.has(macro.macroName) ? "type" : "techn"),
    tags: parsePlantumlTags(read("tags")),
    sprite: read("sprite"),
    relations: [],
    link: read("link"),
    properties: systemShapeProperties(macro.macroName),
    sourceLocation: macro.range,
  };
};

/** A container with a `{ … }` of its own is a boundary, as it is for
 *  Structurizr; what only a macro says goes to `role` and `technology`. */
const elementAsBoundary = (
  element: Element,
  macroName: string,
  range: SourceLocation,
  children: ChildNames,
): Boundary => {
  const { name, label, kind, description, technology, tags, link } = element;
  const [, level, store] = /^(\w+?)(Db|Queue)?$/.exec(kind)!;
  const role = store === "Db" ? "database" : "queue";
  return {
    ...(store ? { role } : {}),
    ...(technology ? { technology } : {}),
    name,
    label,
    kind: level === "Container" || level === "Component" ? level : "System",
    description: description || undefined,
    tags,
    elementNames: children.elementNames,
    boundaryNames: children.boundaryNames,
    link,
    // A boundary has no other place for these.
    properties:
      kind === "Person" || macroName.endsWith("_Ext")
        ? { "plantuml.macro": macroName }
        : systemShapeProperties(macroName),
    sourceLocation: range,
  };
};

const systemShapeProperties = (
  macroName: string,
): Readonly<Record<string, string>> | undefined => {
  if (
    macroName === "SystemDb" ||
    macroName === "SystemDb_Ext" ||
    macroName === "SystemQueue" ||
    macroName === "SystemQueue_Ext"
  ) {
    return { "plantuml.macro": macroName };
  }
  return undefined;
};

const buildBoundary = (
  macro: BoundaryMacro,
  childContainerNames: readonly string[],
  childBoundaryNames: readonly string[],
  isGrouping: boolean,
  constants: SimpleConstants,
): Boundary | undefined => {
  const read = argReader(macro, constants);
  const alias = read("alias");
  if (!alias) return undefined;
  const label = read("label") ?? "";

  // Decode boundary kind. For generic `Boundary` the `$type` arg
  // controls it: "Enterprise"/"System"/"Container"/anything-else.
  let kind: BoundaryKind = parseBoundaryMacro(macro.macroName);
  if (macro.macroName === "Boundary") {
    switch (read("type")) {
      case "Enterprise": {
        kind = "Enterprise";
        break;
      }
      case "Container": {
        kind = "Container";
        break;
      }
      case "Component": {
        kind = "Component";
        break;
      }
      default: {
        kind = "System";
      }
    }
  }

  const tags = parsePlantumlTags(read("tags"));
  // C4-PlantUML has no `ContainerDb` with contents: go by the name. Around
  // whole containers a `Container_Boundary` is a grouping, not one of them.
  const role =
    kind === "Container" && !isGrouping
      ? boundaryRoleByName(label, alias, tags)
      : undefined;
  return {
    name: alias,
    label,
    kind,
    ...(role ? { role } : {}),
    description: read("descr"),
    tags,
    elementNames: childContainerNames,
    boundaryNames: childBoundaryNames,
    link: read("link"),
    sourceLocation: macro.range,
  };
};

interface RelationEmit {
  readonly from: string;
  readonly relation: Relation;
}

/**
 * Lower a relation macro to one or two `RelationEmit`s (BiRel doubles
 * up). Returns the empty array when `from`/`to` are missing — the
 * preParse + visitor pipeline should reject those upstream, but we
 * never produce `dangling` entries from here.
 */
const buildRelations = (
  macro: RelationMacro,
  constants: SimpleConstants,
): RelationEmit[] => {
  const args = boundArgs(macro);
  const read = (param: string): string | undefined =>
    argString(args.get(param), constants);
  const from0 = read("from");
  const to0 = read("to");
  if (!from0 || !to0) return [];

  // Rel_Back* swaps semantically: `Rel_Back(a, b, "x")` means "b → a".
  const from = macro.back ? to0 : from0;
  const to = macro.back ? from0 : to0;

  const c4Descr = read("descr");

  const base: Relation = {
    to,
    description: read("label") || undefined,
    technology: read("techn"),
    tags: parsePlantumlTags(read("tags")),
    sprite: read("sprite"),
    link: read("link"),
    properties: c4Descr ? { "plantuml.descr": c4Descr } : undefined,
    order: coerceOrder(args.get("e_index") ?? args.get("index"), constants),
    sourceLocation: macro.range,
  };

  if (macro.bidirectional) {
    // Two directed relations — one each way. Same metadata on both;
    // generators that round-trip BiRel collapse them back.
    const back: Relation = {
      ...base,
      to: from,
      sourceLocation: macro.range,
    };
    return [
      { from, relation: base },
      { from: to, relation: back },
    ];
  }
  return [{ from, relation: base }];
};

const leftOut = (macro: ModelMacro, code: string, why: string): ModelIssue => ({
  kind: "loader-warning",
  source: "plantuml",
  code,
  message: `${macro.macroName} at line ${macro.range.start.line} ${why}`,
});

// ── Tree walk ───────────────────────────────────────────────────────

interface ChildNames {
  readonly elementNames: readonly string[];
  readonly boundaryNames: readonly string[];
}

interface Scope {
  readonly isNested: boolean;
  /** Inside an external system or container: so is what it holds. */
  readonly external: boolean;
}

interface WalkAcc {
  readonly elements: Map<string, Element>;
  /** Re-declarations of an alias already in `elements`. Handed to
   *  `buildModel` after the originals so it keeps the first
   *  declaration and reports `duplicate-element-name`. */
  readonly duplicateElements: Element[];
  readonly boundaries: Boundary[];
  readonly rootBoundaryNames: string[];
  readonly pendingRelations: RelationEmit[];
  readonly issues: ModelIssue[];
  readonly constants: SimpleConstants;
}

/**
 * Walk a statement list. Returns the names of immediate
 * children (containers + boundaries) for the caller to slot into the
 * enclosing boundary's name lists.
 */
const walkStatements = (
  statements: readonly DiagramStatement[],
  acc: WalkAcc,
  scope: Scope,
): {
  elementNames: string[];
  boundaryNames: string[];
  hasWorkloads: boolean;
} => {
  // Anything but components, at any depth.
  let hasWorkloads = false;
  const elementNames: string[] = [];
  const boundaryNames: string[] = [];
  const addBoundary = (boundary: Boundary): void => {
    acc.boundaries.push(boundary);
    boundaryNames.push(boundary.name);
    if (!scope.isNested) acc.rootBoundaryNames.push(boundary.name);
  };
  const keepChildren = (children: ChildNames): void => {
    elementNames.push(...children.elementNames);
    boundaryNames.push(...children.boundaryNames);
    if (!scope.isNested) acc.rootBoundaryNames.push(...children.boundaryNames);
  };

  for (const stmt of statements) {
    switch (stmt.kind) {
      case "elementMacro": {
        const element = buildElement(stmt, acc.constants, scope.external);
        if (stmt.body) {
          const inside = walkStatements(stmt.body.children, acc, {
            isNested: true,
            external: scope.external || element?.external === true,
          });
          hasWorkloads ||= inside.hasWorkloads;
          if (!element) keepChildren(inside);
          else if (inside.elementNames.length + inside.boundaryNames.length) {
            hasWorkloads ||= !element.kind.startsWith("Component");
            addBoundary(
              elementAsBoundary(
                element,
                stmt.macroName,
                stmt.body.range,
                inside,
              ),
            );
            break;
          }
        }
        if (element) {
          hasWorkloads ||= !element.kind.startsWith("Component");
          // Collision detection happens in buildModel: keep the first
          // declaration here and pass re-declarations through so the
          // build layer reports duplicate-element-name.
          if (acc.elements.has(element.name)) {
            acc.duplicateElements.push(element);
          } else {
            acc.elements.set(element.name, element);
            elementNames.push(element.name);
          }
        } else {
          acc.issues.push(
            leftOut(stmt, "element-without-alias", "has no alias — left out."),
          );
        }
        break;
      }
      case "boundaryMacro": {
        // Recurse first to collect children, then build the boundary
        // with their names.
        const childResult = walkStatements(stmt.children, acc, {
          ...scope,
          isNested: true,
        });
        hasWorkloads ||= childResult.hasWorkloads;
        const boundary = buildBoundary(
          stmt,
          childResult.elementNames,
          childResult.boundaryNames,
          childResult.hasWorkloads,
          acc.constants,
        );
        if (boundary) {
          addBoundary(boundary);
        } else {
          // Nothing can refer to it, but what is inside is still there: it
          // belongs to the boundary around.
          keepChildren(childResult);
          acc.issues.push(
            leftOut(
              stmt,
              "boundary-without-alias",
              "has no alias — left out, its contents are kept.",
            ),
          );
        }
        break;
      }
      case "relationMacro": {
        const relations = buildRelations(stmt, acc.constants);
        acc.pendingRelations.push(...relations);
        if (relations.length === 0) {
          acc.issues.push(
            leftOut(
              stmt,
              "relation-without-ends",
              "does not name both of its ends — left out.",
            ),
          );
        }
        break;
      }
      case "layoutMacro": {
        // No Model effect.
        break;
      }
    }
  }

  return { elementNames, boundaryNames, hasWorkloads };
};

// ── Public entry ────────────────────────────────────────────────────

export interface PumlToModelOptions {
  /** Properties extracted from `SetPropertyHeader` / `AddProperty`
   *  prefixes by `preParse`, keyed by the 1-based target-macro line.
   *  Empty / omitted leaves `Element.properties` /
   *  `Relation.properties` untouched on the output Model. */
  readonly attachedProperties?: ReadonlyMap<
    number,
    Readonly<Record<string, string>>
  >;
  readonly simpleConstants?: SimpleConstants;
}

const lookupProperties = (
  loc: SourceLocation | undefined,
  attached: PumlToModelOptions["attachedProperties"],
): Readonly<Record<string, string>> | undefined =>
  loc && attached ? attached.get(loc.start.line) : undefined;

/**
 * Attach `AddProperty` rows extracted by preParse to elements,
 * boundaries, and per-element relations by matching the target
 * macro's 1-based start line. Returns a new Model when any node
 * picked up properties; the input Model is reused unchanged
 * otherwise so the no-properties path stays allocation-free.
 */
const attachPropertiesToModel = (
  model: ReturnType<typeof buildModel>["model"],
  attached: PumlToModelOptions["attachedProperties"],
): ReturnType<typeof buildModel>["model"] => {
  if (!attached || attached.size === 0) return model;

  const withProps = (relations: readonly Relation[]): readonly Relation[] =>
    relations.map((r) => {
      const props = lookupProperties(r.sourceLocation, attached);
      return props ? { ...r, properties: { ...r.properties, ...props } } : r;
    });

  let changed = false;
  const elements: Record<string, (typeof model.elements)[string]> = {};
  for (const [name, el] of Object.entries(model.elements)) {
    let next = el;
    const elProps = lookupProperties(el.sourceLocation, attached);
    if (elProps) {
      next = { ...next, properties: { ...next.properties, ...elProps } };
      changed = true;
    }
    const newRels = withProps(el.relations);
    if (newRels.some((r, i) => r !== el.relations[i])) {
      next = { ...next, relations: newRels };
      changed = true;
    }
    elements[name] = next;
  }

  const boundaries: Record<string, (typeof model.boundaries)[string]> = {};
  for (const [name, b] of Object.entries(model.boundaries)) {
    let next = b;
    const bProps = lookupProperties(b.sourceLocation, attached);
    if (bProps) {
      next = { ...next, properties: { ...next.properties, ...bProps } };
      changed = true;
    }
    const newRels = b.relations && withProps(b.relations);
    if (newRels?.some((r, i) => r !== b.relations?.[i])) {
      next = { ...next, relations: newRels };
      changed = true;
    }
    boundaries[name] = next;
  }

  return changed ? { ...model, elements, boundaries } : model;
};

/**
 * Lower a `FileNode` AST to a `Model`. PUML has no workspace concept,
 * so `Model.workspace` is left undefined. We process only the first
 * diagram (preParse stripped the rest already).
 */
export const toModel = (
  file: FileNode,
  options: PumlToModelOptions = {},
): LoadResult => {
  const acc: WalkAcc = {
    elements: new Map(),
    duplicateElements: [],
    boundaries: [],
    rootBoundaryNames: [],
    pendingRelations: [],
    issues: [],
    constants: options.simpleConstants ?? new Map(),
  };
  const diagram = file.diagrams[0];
  if (diagram) {
    walkStatements(diagram.statements, acc, {
      isNested: false,
      external: false,
    });
  }

  // Apply pending relations to their sources: an element or, failing
  // that, a boundary. An unknown target is reported as a
  // `dangling-relation` by `validateModel` (called from `buildModel`).
  const boundaryIndex = new Map(
    acc.boundaries.map((b, i) => [b.name, i] as const).toReversed(),
  );
  for (const emit of acc.pendingRelations) {
    const source = acc.elements.get(emit.from);
    const boundary = boundaryIndex.get(emit.from);
    if (!source && boundary !== undefined) {
      const b = acc.boundaries[boundary];
      acc.boundaries[boundary] = {
        ...b,
        relations: [...(b.relations ?? []), emit.relation],
      };
      continue;
    }
    if (!source) {
      acc.issues.push({
        kind: "loader-warning",
        source: "plantuml",
        code: "relationship-source-not-resolved",
        message: `Relationship source "${emit.from}" is not declared; relation to "${emit.relation.to}" was ignored.`,
        element: emit.from,
      });
      continue;
    }
    acc.elements.set(emit.from, {
      ...source,
      relations: [...source.relations, emit.relation],
    });
  }

  const built = buildModel({
    elements: [...acc.elements.values(), ...acc.duplicateElements],
    boundaries: acc.boundaries,
    rootBoundaryNames: acc.rootBoundaryNames,
    preIssues: acc.issues,
  });

  return {
    model: attachPropertiesToModel(built.model, options.attachedProperties),
    issues: built.issues,
  };
};
