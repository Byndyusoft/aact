/**
 * C4-PlantUML CST → AST visitor.
 *
 * Walks the chevrotain CST produced by `parser.ts` and converts each
 * recognised node into a typed AST node from `ast.ts`. Source
 * positions captured by chevrotain's `positionTracking: "full"` lexer
 * are promoted to `SourceLocation` on every AST node — without this,
 * downstream `Model.sourceLocation` chains would lose their anchor to
 * the user's `.puml` file.
 *
 * The visitor is a thin layout transformer — no semantic validation.
 * Disambiguation of macro families (Context vs Container, BiRel,
 * RelIndex, etc.) happens in `toModel.ts`. The visitor's job is to
 * land each CST node in the right AST shape and pass it on.
 */

import type { CstNode, IToken } from "chevrotain";

import type { SourceLocation, SourcePosition } from "../../../model";
import { bindArguments } from "../macros";
import { decodePlantumlText } from "../strings";
import type {
  ArgumentValue,
  BoundaryMacro,
  BoundaryMacroName,
  DiagramName,
  DiagramNode,
  DiagramStatement,
  ElementMacro,
  ElementMacroName,
  FileNode,
  FunctionCallValue,
  LayoutMacro,
  NamedArg,
  RelationMacro,
} from "./ast";
import { c4PumlParser } from "./parser";

// ── Position / range helpers ────────────────────────────────────────

/**
 * Fallback end token for a partially-recovered macro call. chevrotain
 * error recovery may leave `RParen` / `RBrace` arrays empty if the
 * parser bailed before consuming the closing token; we fall back to
 * the last token seen inside the CST subtree (always present because
 * the rule consumed at least the keyword). Without this, every
 * recovery case throws on `children.RParen[0]`.
 */
const lastTokenIn = (cst: CstNode, fallback: IToken): IToken => {
  const tokens = collectTokens(cst);
  return tokens.at(-1) ?? fallback;
};

const startOf = (token: IToken): SourcePosition => ({
  line: token.startLine!,
  col: token.startColumn!,
  offset: token.startOffset,
});

const endOf = (token: IToken): SourcePosition => ({
  line: token.endLine!,
  col: token.endColumn! + 1,
  offset: token.endOffset! + 1,
});

const rangeOf = (
  first: IToken,
  last: IToken,
  file: string,
): SourceLocation => ({
  file,
  start: startOf(first),
  end: endOf(last),
});

const tokenRange = (token: IToken, file: string): SourceLocation => ({
  file,
  start: startOf(token),
  end: endOf(token),
});

/**
 * Pull every leaf `IToken` out of a `CstNode` subtree. chevrotain
 * stores children either as `IToken[]` (terminals) or `CstNode[]`
 * (non-terminals), so we recurse on both. Used to compute the
 * enclosing range of a CST node.
 */
const collectTokens = (cst: CstNode): IToken[] => {
  const out: IToken[] = [];
  const visit = (node: CstNode): void => {
    for (const key of Object.keys(node.children)) {
      const arr = (node.children as Record<string, unknown[]>)[key];
      for (const child of arr) {
        if (child && typeof child === "object" && "image" in child) {
          out.push(child as IToken);
        } else if (child && typeof child === "object" && "children" in child) {
          visit(child as CstNode);
        }
      }
    }
  };
  visit(cst);
  return out;
};

const cstRange = (cst: CstNode, file: string): SourceLocation => {
  const tokens = collectTokens(cst);
  if (tokens.length === 0) {
    // Should never happen for a successfully-parsed rule; defensive
    // placeholder so SourceLocation contract holds.
    return {
      file,
      start: { line: 1, col: 1, offset: 0 },
      end: { line: 1, col: 1, offset: 0 },
    };
  }
  let first = tokens[0];
  let last = tokens[0];
  for (const t of tokens) {
    if (t.startOffset < first.startOffset) first = t;
    if ((t.endOffset ?? t.startOffset) > (last.endOffset ?? last.startOffset))
      last = t;
  }
  return rangeOf(first, last, file);
};

// ── String literal unescape ────────────────────────────────────────

/** `"..."` / `'...'` → the text it stands for. */
const unwrapStringLiteral = (image: string): string =>
  decodePlantumlText(image.slice(1, -1));

const diagramNameFromStartUml = (
  token: IToken,
  file: string,
): DiagramName | undefined => {
  const m = /^@startuml\b(?<rest>[^\r\n]*)/.exec(token.image);
  const raw = m?.groups?.rest.trim();
  if (!raw) return undefined;
  const quoted =
    (raw.startsWith('"') && raw.endsWith('"')) ||
    (raw.startsWith("'") && raw.endsWith("'"));
  return {
    kind: "diagramName",
    range: tokenRange(token, file),
    value: quoted ? unwrapStringLiteral(raw) : raw,
    form: quoted ? "string" : "identifier",
  };
};

// ── Known named-arg names ──────────────────────────────────────────

/**
 * Named-arg keys the C4-PUML stdlib documents. Anything else goes to
 * `unknownNamedArgs` on the parent macro AST node so future stdlib
 * extensions don't crash existing files.
 *
 * Reference signatures: `C4_Container.puml` / `C4.puml` /
 * `C4_Dynamic.puml` / `C4_Sequence.puml`. Names quoted verbatim
 * (sans `$` prefix — visitor strips that when reading the key).
 */
const KNOWN_NAMED_ARGS: ReadonlySet<string> = new Set([
  "alias",
  "label",
  "techn",
  "descr",
  "sprite",
  "tags",
  "link",
  "type",
  "baseShape",
  "index",
  "e_index",
  "rel",
  "from",
  "to",
]);

// ── Element / boundary keyword extraction ──────────────────────────

/**
 * `elementKeyword` and `boundaryKeyword` CST nodes are `OR(…)` rules
 * — exactly one alt token fires. Grab whichever non-empty array of
 * `IToken` we find and return its single token. The token's
 * `tokenType.name` is the macro name (e.g. `Container`, `Person_Ext`).
 */
const firstChildToken = (cst: CstNode): IToken => {
  for (const key of Object.keys(cst.children)) {
    const arr = (cst.children as Record<string, IToken[]>)[key];
    if (arr.length > 0 && "image" in arr[0]) return arr[0];
  }
  throw new Error(`No child token found in CST node "${cst.name}"`);
};

/**
 * Map keyword token name → AST `ElementMacroName`. Token type names
 * follow our own conventions (`PersonExt`, `SystemDbExt`) but the AST
 * uses the stdlib-canonical spelling (`Person_Ext`, `SystemDb_Ext`).
 */
const ELEMENT_TOKEN_TO_MACRO_NAME: ReadonlyMap<string, ElementMacroName> =
  new Map([
    ["Person", "Person"],
    ["PersonExt", "Person_Ext"],
    ["System", "System"],
    ["SystemDb", "SystemDb"],
    ["SystemQueue", "SystemQueue"],
    ["SystemExt", "System_Ext"],
    ["SystemDbExt", "SystemDb_Ext"],
    ["SystemQueueExt", "SystemQueue_Ext"],
    ["Container", "Container"],
    ["ContainerDb", "ContainerDb"],
    ["ContainerQueue", "ContainerQueue"],
    ["ContainerExt", "Container_Ext"],
    ["ContainerDbExt", "ContainerDb_Ext"],
    ["ContainerQueueExt", "ContainerQueue_Ext"],
    ["Component", "Component"],
    ["ComponentDb", "ComponentDb"],
    ["ComponentQueue", "ComponentQueue"],
    ["ComponentExt", "Component_Ext"],
    ["ComponentDbExt", "ComponentDb_Ext"],
    ["ComponentQueueExt", "ComponentQueue_Ext"],
  ]);

const BOUNDARY_TOKEN_TO_MACRO_NAME: ReadonlyMap<string, BoundaryMacroName> =
  new Map([
    ["EnterpriseBoundary", "Enterprise_Boundary"],
    ["SystemBoundary", "System_Boundary"],
    ["ContainerBoundary", "Container_Boundary"],
    ["Boundary", "Boundary"],
  ]);

const RELATION_TOKEN_TO_MACRO_NAME: ReadonlyMap<string, string> = new Map([
  ["RelGeneric", "Rel_"],
  ["Rel", "Rel"],
  ["RelDown", "Rel_D"],
  ["RelUp", "Rel_U"],
  ["RelLeft", "Rel_L"],
  ["RelRight", "Rel_R"],
  ["RelDownLong", "Rel_Down"],
  ["RelUpLong", "Rel_Up"],
  ["RelLeftLong", "Rel_Left"],
  ["RelRightLong", "Rel_Right"],
  ["RelBack", "Rel_Back"],
  ["RelBackDown", "Rel_Back_D"],
  ["RelBackUp", "Rel_Back_U"],
  ["RelBackLeft", "Rel_Back_L"],
  ["RelBackRight", "Rel_Back_R"],
  ["RelNeighbor", "Rel_Neighbor"],
  ["RelBackNeighbor", "Rel_Back_Neighbor"],
  ["BiRel", "BiRel"],
  ["BiRelDown", "BiRel_D"],
  ["BiRelUp", "BiRel_U"],
  ["BiRelLeft", "BiRel_L"],
  ["BiRelRight", "BiRel_R"],
  ["BiRelDownLong", "BiRel_Down"],
  ["BiRelUpLong", "BiRel_Up"],
  ["BiRelLeftLong", "BiRel_Left"],
  ["BiRelRightLong", "BiRel_Right"],
  ["BiRelNeighbor", "BiRel_Neighbor"],
  ["RelIndex", "RelIndex"],
  ["RelIndexBack", "RelIndex_Back"],
  ["RelIndexNeighbor", "RelIndex_Neighbor"],
  ["RelIndexBackNeighbor", "RelIndex_Back_Neighbor"],
  ["RelIndexDown", "RelIndex_D"],
  ["RelIndexUp", "RelIndex_U"],
  ["RelIndexLeft", "RelIndex_L"],
  ["RelIndexRight", "RelIndex_R"],
  ["RelIndexDownLong", "RelIndex_Down"],
  ["RelIndexUpLong", "RelIndex_Up"],
  ["RelIndexLeftLong", "RelIndex_Left"],
  ["RelIndexRightLong", "RelIndex_Right"],
]);

type Direction = "D" | "U" | "L" | "R";

/** `Rel_Back_L` / `BiRel_Left` → `L`. */
const directionOf = (macroName: string): Direction | undefined =>
  /_([DULR])(?:own|p|eft|ight)?$/u.exec(macroName)?.[1] as
    Direction | undefined;

/** The tokens of an `argAtom` CST node: one, or a text in parentheses. */
const atomTokens = (cst: CstNode): IToken[] => {
  const { keywordArgValue: keyword, textInParens } = cst.children as {
    keywordArgValue?: CstNode[];
    textInParens?: CstNode[];
  };
  if (!textInParens) return [firstChildToken(keyword ? keyword[0] : cst)];
  return collectTokens(cst).toSorted((a, b) => a.startOffset - b.startOffset);
};

const atomValue = (t: IToken, file: string): ArgumentValue => {
  const name = t.tokenType.name;
  if (name === "StringLiteral" || name === "SingleStringLiteral") {
    return {
      kind: "string",
      range: tokenRange(t, file),
      value: unwrapStringLiteral(t.image),
    };
  }
  // Integers land as bareToken too — `argString` returns `.value`, and
  // `coerceOrder` applies `Number()` consistently with the quoted
  // numeric form `$index="3"`.
  return { kind: "bareToken", range: tokenRange(t, file), value: t.image };
};

/** True for the `$e_index` slot of a dynamic `Rel_(…)`: an `Index()`
 *  call, a number, a string or a `$variable` — never an alias. */
const isIndexArgument = (value: ArgumentValue): boolean =>
  value.kind !== "bareToken" ||
  /^-?\d+$/u.test(value.value) ||
  value.value.startsWith("$");

const ARROW_DIRECTIONS: Readonly<Record<string, Direction>> = {
  d: "D",
  down: "D",
  u: "U",
  up: "U",
  l: "L",
  left: "L",
  r: "R",
  right: "R",
};

/** `"-UP->>"` → `U`; undefined when the arrow names no direction. */
const arrowDirection = (
  value: ArgumentValue | undefined,
): Direction | undefined => {
  if (value?.kind !== "string" && value?.kind !== "bareToken") return undefined;
  const m = /[-.](up|down|left|right|u|d|l|r)[-.]/iu.exec(value.value);
  return m ? ARROW_DIRECTIONS[m[1].toLowerCase()] : undefined;
};

/**
 * Generic `Rel_` — C4.puml declares `Rel_($alias1, $alias2, $label,
 * $direction)` and one more with `$techn` before the arrow; C4_Dynamic.puml
 * adds a leading `$e_index` to both. PlantUML goes by the number of
 * arguments: six, or five led by an index value, are the dynamic form.
 * The result names the arguments the way `Rel` does.
 */
const bindGenericRel = (
  positionals: readonly ArgumentValue[],
  named: readonly NamedArg[],
): {
  index?: ArgumentValue;
  positionals: ArgumentValue[];
  namedArgs: NamedArg[];
  direction?: Direction;
} => {
  const has = (name: string): boolean => named.some((a) => a.name === name);
  const count = positionals.length + named.length;
  const dynamic =
    has("e_index") ||
    count >= 6 ||
    (count === 5 && positionals.length > 0 && isIndexArgument(positionals[0]));
  const params = [
    ...(dynamic ? ["e_index"] : []),
    "alias1",
    "alias2",
    "label",
    ...(has("techn") || count - Number(dynamic) >= 5 ? ["techn"] : []),
    "direction",
  ];
  const bound = bindArguments(
    params,
    positionals,
    named.map((a) => [a.name, a.value] as const),
  );
  const ends = [bound.get("alias1"), bound.get("alias2")];
  return {
    index: bound.get("e_index"),
    // An end that is not given leaves none for the other to be taken for.
    positionals: ends[0] && ends[1] ? [ends[0], ends[1]] : [],
    namedArgs: [
      ...named.filter((a) => !params.includes(a.name)),
      ...["label", "techn"].flatMap((name): NamedArg[] => {
        const value = bound.get(name);
        return value
          ? [{ kind: "namedArg", range: value.range, name, value }]
          : [];
      }),
    ],
    direction: arrowDirection(bound.get("direction")),
  };
};

// ── Visitor ─────────────────────────────────────────────────────────

const BaseVisitor = c4PumlParser.getBaseCstVisitorConstructor();

class C4PumlAstBuilder extends BaseVisitor {
  // Closed over via `buildAst(cst, filePath)`.
  private filePath = "";

  constructor() {
    super();
    // We do NOT call `validateVisitor()` — chevrotain's check enforces
    // a 1-to-1 method-per-rule contract, but we walk CST nodes
    // manually (delegating from `statement` to `elementCall`/etc.
    // without going through the `OR` indirection). The walker covers
    // every reachable production from `pumlFile`; missing-method bugs
    // surface immediately in the visitor smoke tests.
  }

  /** Top-level entry — `parser.pumlFile()` CST → `FileNode`. */
  build(cst: CstNode, filePath: string): FileNode {
    this.filePath = filePath;
    const diagrams: DiagramNode[] = [];
    const diagramCsts = (cst.children as { diagram?: CstNode[] }).diagram ?? [];
    for (const d of diagramCsts) {
      diagrams.push(this.diagram(d));
    }
    return {
      kind: "file",
      range: cstRange(cst, filePath),
      diagrams,
    };
  }

  // ── Top-level rules ──────────────────────────────────────────────

  diagram(cst: CstNode): DiagramNode {
    const file = this.filePath;
    const children = cst.children as {
      StartUml: IToken[];
      EndUml?: IToken[];
      diagramName?: CstNode[];
      statement?: CstNode[];
    };
    const start = children.StartUml[0];
    const end = children.EndUml?.[0] ?? start;
    const name = children.diagramName
      ? this.diagramName(children.diagramName[0])
      : diagramNameFromStartUml(start, file);
    return {
      kind: "diagram",
      range: rangeOf(start, end, file),
      name,
      statements: this.statements(children.statement),
    };
  }

  diagramName(cst: CstNode): DiagramName {
    const children = cst.children as {
      Identifier?: IToken[];
      StringLiteral?: IToken[];
    };
    if (children.StringLiteral) {
      const t = children.StringLiteral[0];
      return {
        kind: "diagramName",
        range: tokenRange(t, this.filePath),
        value: unwrapStringLiteral(t.image),
        form: "string",
      };
    }
    const t = children.Identifier![0];
    return {
      kind: "diagramName",
      range: tokenRange(t, this.filePath),
      value: t.image,
      form: "identifier",
    };
  }

  statements(csts: readonly CstNode[] = []): DiagramStatement[] {
    return csts
      .map((s) => this.statement(s))
      .filter((s): s is DiagramStatement => s !== undefined);
  }

  statement(cst: CstNode): DiagramStatement | undefined {
    const children = cst.children as {
      boundaryCall?: CstNode[];
      elementCall?: CstNode[];
      relationCall?: CstNode[];
      layoutCall?: CstNode[];
    };
    if (children.boundaryCall)
      return this.boundaryCall(children.boundaryCall[0]);
    if (children.elementCall) return this.elementCall(children.elementCall[0]);
    if (children.relationCall)
      return this.relationCall(children.relationCall[0]);
    if (children.layoutCall) return this.layoutCall(children.layoutCall[0]);
    return undefined;
  }

  // ── Element / boundary / relation / layout calls ────────────────

  elementCall(cst: CstNode): ElementMacro {
    const file = this.filePath;
    const children = cst.children as {
      elementKeyword: CstNode[];
      LParen?: IToken[];
      RParen?: IToken[];
      LBrace?: IToken[];
      RBrace?: IToken[];
      argList?: CstNode[];
      statement?: CstNode[];
    };
    const keywordToken = firstChildToken(children.elementKeyword[0]);
    const macroName = ELEMENT_TOKEN_TO_MACRO_NAME.get(
      keywordToken.tokenType.name,
    );
    if (!macroName) {
      throw new Error(
        `Unknown element keyword token "${keywordToken.tokenType.name}"`,
      );
    }
    const args = this.argList(children.argList?.[0]);
    const endToken = children.RParen?.[0] ?? lastTokenIn(cst, keywordToken);
    return {
      kind: "elementMacro",
      range: rangeOf(keywordToken, endToken, file),
      macroName,
      positionals: args.positionals,
      namedArgs: args.knownNamed,
      unknownNamedArgs: args.unknownNamed,
      ...(children.LBrace
        ? {
            body: {
              range: rangeOf(
                keywordToken,
                children.RBrace?.[0] ?? lastTokenIn(cst, keywordToken),
                file,
              ),
              children: this.statements(children.statement),
            },
          }
        : {}),
    };
  }

  boundaryCall(cst: CstNode): BoundaryMacro {
    const file = this.filePath;
    const children = cst.children as {
      boundaryKeyword: CstNode[];
      LParen?: IToken[];
      RParen?: IToken[];
      LBrace?: IToken[];
      RBrace?: IToken[];
      argList?: CstNode[];
      statement?: CstNode[];
    };
    const keywordToken = firstChildToken(children.boundaryKeyword[0]);
    const macroName = BOUNDARY_TOKEN_TO_MACRO_NAME.get(
      keywordToken.tokenType.name,
    );
    if (!macroName) {
      throw new Error(
        `Unknown boundary keyword token "${keywordToken.tokenType.name}"`,
      );
    }
    const args = this.argList(children.argList?.[0]);
    const endToken = children.RBrace?.[0] ?? lastTokenIn(cst, keywordToken);
    return {
      kind: "boundaryMacro",
      range: rangeOf(keywordToken, endToken, file),
      macroName,
      positionals: args.positionals,
      namedArgs: args.knownNamed,
      unknownNamedArgs: args.unknownNamed,
      children: this.statements(children.statement),
    };
  }

  relationCall(cst: CstNode): RelationMacro {
    const file = this.filePath;
    const children = cst.children as {
      relationKeyword: CstNode[];
      LParen?: IToken[];
      RParen?: IToken[];
      argList?: CstNode[];
    };
    const keywordToken = firstChildToken(children.relationKeyword[0]);
    const macroName = RELATION_TOKEN_TO_MACRO_NAME.get(
      keywordToken.tokenType.name,
    );
    if (!macroName) {
      throw new Error(
        `Unknown relation keyword token "${keywordToken.tokenType.name}"`,
      );
    }
    const args = this.argList(children.argList?.[0]);
    // `RelIndex*` first positional is `$e_index` — split it out so
    // toModel doesn't have to re-derive variant flavour. Unless it is
    // given by name.
    const indexed =
      macroName.startsWith("RelIndex") &&
      !args.knownNamed.some((a) => a.name === "e_index");
    const generic =
      macroName === "Rel_"
        ? bindGenericRel(args.positionals, [
            ...args.knownNamed,
            ...args.unknownNamed,
          ])
        : undefined;
    const indexPositional =
      generic?.index ?? (indexed ? args.positionals[0] : undefined);
    const restPositionals =
      generic?.positionals ??
      (indexed ? args.positionals.slice(1) : args.positionals);
    const endToken = children.RParen?.[0] ?? lastTokenIn(cst, keywordToken);
    return {
      kind: "relationMacro",
      range: rangeOf(keywordToken, endToken, file),
      macroName,
      bidirectional: macroName.startsWith("BiRel"),
      back: macroName.includes("_Back"),
      neighbor: macroName.includes("_Neighbor"),
      direction: generic ? generic.direction : directionOf(macroName),
      indexPositional,
      positionals: restPositionals,
      namedArgs: generic?.namedArgs ?? args.knownNamed,
      unknownNamedArgs: args.unknownNamed,
    };
  }

  layoutCall(cst: CstNode): LayoutMacro {
    const file = this.filePath;
    const children = cst.children as {
      layoutKeyword: CstNode[];
      RParen?: IToken[];
      argList?: CstNode[];
    };
    const keywordToken = firstChildToken(children.layoutKeyword[0]);
    const args = this.argList(children.argList?.[0]);
    const endToken = children.RParen?.[0] ?? lastTokenIn(cst, keywordToken);
    return {
      kind: "layoutMacro",
      range: rangeOf(keywordToken, endToken, file),
      macroName: keywordToken.image,
      positionals: args.positionals,
    };
  }

  // ── Argument list / values ──────────────────────────────────────

  /**
   * Walk an `argList` CST node and split arguments into three buckets:
   * positionals (no `$name=`), known named args (`$name=` where name
   * is in `KNOWN_NAMED_ARGS`), and unknown named args (`$name=`
   * preserved for round-trip but ignored by toModel).
   *
   * The argList rule keeps positionals and named args interleaved in
   * the order written by the user. We preserve order WITHIN each
   * bucket but not across buckets: `bindArguments` does not need it.
   */
  /** `cst` is absent when the call has no `(`. */
  argList(cst: CstNode | undefined): {
    positionals: ArgumentValue[];
    knownNamed: NamedArg[];
    unknownNamed: NamedArg[];
  } {
    const positionals: ArgumentValue[] = [];
    const knownNamed: NamedArg[] = [];
    const unknownNamed: NamedArg[] = [];
    const { argument = [], Comma: commas = [] } = (cst?.children ?? {}) as {
      argument?: CstNode[];
      Comma?: IToken[];
    };
    let comma = 0;
    let filled = true;
    for (const arg of argument) {
      // A comma with nothing before it holds the place of an empty
      // argument: `Container(api, "API", , "Description")`.
      const start = cstRange(arg, this.filePath).start.offset;
      for (; comma < commas.length; comma++) {
        const token = commas[comma];
        if (token.startOffset > start) break;
        if (!filled) {
          positionals.push({
            kind: "bareToken",
            range: rangeOf(token, token, this.filePath),
            value: "",
          });
        }
        filled = false;
      }
      filled = true;
      const argChildren = arg.children as {
        namedArg?: CstNode[];
        argValue?: CstNode[];
      };
      if (argChildren.namedArg) {
        const na = this.namedArg(argChildren.namedArg[0]);
        if (KNOWN_NAMED_ARGS.has(na.name)) knownNamed.push(na);
        else unknownNamed.push(na);
      } else if (argChildren.argValue) {
        positionals.push(this.argValue(argChildren.argValue[0]));
      }
    }
    return { positionals, knownNamed, unknownNamed };
  }

  namedArg(cst: CstNode): NamedArg {
    const file = this.filePath;
    const children = cst.children as {
      NamedArgKey: IToken[];
      Equals: IToken[];
      argValue?: CstNode[];
    };
    const keyToken = children.NamedArgKey[0];
    const value: ArgumentValue = children.argValue
      ? this.argValue(children.argValue[0])
      : {
          kind: "bareToken",
          range: tokenRange(children.Equals[0], file),
          value: "",
        };
    // Strip leading `$` from the key.
    const name = keyToken.image.startsWith("$")
      ? keyToken.image.slice(1)
      : keyToken.image;
    return {
      kind: "namedArg",
      range: { file, start: startOf(keyToken), end: value.range.end },
      name,
      value,
    };
  }

  argValue(cst: CstNode): ArgumentValue {
    const file = this.filePath;
    const children = cst.children as {
      functionCallValue?: CstNode[];
      argAtom?: CstNode[];
    };
    if (children.functionCallValue) {
      return this.functionCallValue(children.functionCallValue[0]);
    }
    const [first, ...others] = children.argAtom ?? [];
    const atoms = first ? atomTokens(first) : [];
    for (const atom of others) atoms.push(...atomTokens(atom));
    if (atoms.length === 0) {
      return { kind: "bareToken", range: cstRange(cst, file), value: "" };
    }
    if (atoms.length === 1) return atomValue(atoms[0], file);
    // Unquoted argument spanning several tokens (`Container 2`,
    // `Node.js`): the source text, whitespace runs folded to a space,
    // with the escapes a quoted label would get.
    let text = "";
    let previousEnd = atoms[0].startOffset;
    for (const t of atoms) {
      if (t.startOffset > previousEnd) text += " ";
      text += t.image;
      previousEnd = (t.endOffset ?? t.startOffset) + 1;
    }
    return {
      kind: "bareToken",
      range: rangeOf(atoms[0], atoms.at(-1)!, file),
      value: unwrapStringLiteral(`"${text}"`),
    };
  }

  functionCallValue(cst: CstNode): FunctionCallValue {
    const file = this.filePath;
    const children = cst.children as {
      Identifier?: IToken[];
      PercentIdentifier?: IToken[];
      LParen: IToken[];
      RParen?: IToken[];
      argList?: CstNode[];
    };
    const nameToken =
      children.Identifier?.[0] ?? children.PercentIdentifier![0];
    const args = this.argList(children.argList?.[0]);
    // Inline function-call values rarely use named args, but the
    // grammar permits them — flatten knownNamed+unknownNamed back
    // into `args` order-preserved is more work than it's worth.
    // toModel only inspects positionals on FunctionCallValue (e.g.
    // for `Index()` we don't even read positionals).
    return {
      kind: "functionCallValue",
      range: rangeOf(
        nameToken,
        children.RParen?.[0] ?? lastTokenIn(cst, nameToken),
        file,
      ),
      functionName: nameToken.image,
      args: args.positionals,
    };
  }
}

const visitor = new C4PumlAstBuilder();

/**
 * Entry point — chevrotain CST + file path → typed `FileNode` AST.
 * `filePath` is propagated into every `SourceLocation` so downstream
 * diagnostics carry the original file reference.
 */
export const buildAst = (cst: CstNode, filePath: string): FileNode =>
  visitor.build(cst, filePath);
