/**
 * C4-PlantUML parser (chevrotain `CstParser`).
 *
 * Mirrors the shape of the Structurizr parser one rule at a time:
 *   pumlFile → diagram* → statement* → macroCall | boundaryCall
 *
 * The grammar deliberately models the **C4 macro call layer** only —
 * everything else (raw PlantUML, opaque macros, `!directive` lines)
 * is stripped or normalised in a pre-parse pass and never reaches the
 * parser. See `preParse.ts` for that layer.
 *
 * Adding a new C4 macro:
 *   1. Add a token in `tokens.ts` (don't forget the longer_alt order).
 *   2. Add an ALT in `statement` / `boundaryCall`.
 *   3. Lower it in `visitor.ts` → AST node from `ast.ts`.
 *   4. Map the AST → Model in `toModel.ts`.
 *
 * Recovery: chevrotain in-built error recovery is enabled, so one
 * pass can report several errors, not only the first.
 */

import type {
  IParserErrorMessageProvider,
  IToken,
  TokenType,
} from "chevrotain";
import { CstParser, defaultParserErrorProvider, EOF } from "chevrotain";

import { skipGrammarValidations } from "../../_shared/grammarValidation";
import { C4_VALUE_FUNCTIONS } from "../macros";
import {
  allTokens,
  BareText,
  BiRel,
  BiRelDown,
  BiRelDownLong,
  BiRelLeft,
  BiRelLeftLong,
  BiRelNeighbor,
  BiRelRight,
  BiRelRightLong,
  BiRelUp,
  BiRelUpLong,
  Boundary,
  Comma,
  Component,
  ComponentDb,
  ComponentDbExt,
  ComponentExt,
  ComponentQueue,
  ComponentQueueExt,
  Container,
  ContainerBoundary,
  ContainerDb,
  ContainerDbExt,
  ContainerExt,
  ContainerQueue,
  ContainerQueueExt,
  EndUml,
  EnterpriseBoundary,
  Equals,
  Identifier,
  IntegerLiteral,
  LayDistance,
  LayDown,
  LayDownLong,
  LayLeft,
  LayLeftLong,
  LayRight,
  LayRightLong,
  LayUp,
  LayUpLong,
  LBrace,
  LParen,
  NamedArgKey,
  PercentIdentifier,
  Person,
  PersonExt,
  RBrace,
  Rel,
  RelBack,
  RelBackDown,
  RelBackLeft,
  RelBackNeighbor,
  RelBackRight,
  RelBackUp,
  RelDown,
  RelDownLong,
  RelGeneric,
  RelIndex,
  RelIndexBack,
  RelIndexBackNeighbor,
  RelIndexDown,
  RelIndexDownLong,
  RelIndexLeft,
  RelIndexLeftLong,
  RelIndexNeighbor,
  RelIndexRight,
  RelIndexRightLong,
  RelIndexUp,
  RelIndexUpLong,
  RelLeft,
  RelLeftLong,
  RelNeighbor,
  RelRight,
  RelRightLong,
  RelUp,
  RelUpLong,
  RParen,
  SingleStringLiteral,
  StartUml,
  StringLiteral,
  System,
  SystemBoundary,
  SystemDb,
  SystemDbExt,
  SystemExt,
  SystemQueue,
  SystemQueueExt,
} from "./tokens";

/** Gates tell the alternatives of a value apart: working out longer
 *  lookaheads for them would cost most of the start-up time. */
const ONE_TOKEN = { MAX_LOOKAHEAD: 1, IGNORE_AMBIGUITIES: true } as const;

/** Chevrotain lists every token that could follow, and any macro name can
 *  be a value: these messages would be a hundred lines long. */
const errorMessageProvider: IParserErrorMessageProvider = {
  ...defaultParserErrorProvider,
  buildNoViableAltMessage: ({ actual }) => expectingValue(actual),
  buildEarlyExitMessage: ({ actual }) => expectingValue(actual),
};
const expectingValue = ([found]: readonly IToken[]): string =>
  `Expecting an argument value (a string, a number, a name or a call) but found --> '${found.image}' <--`;

/** Functions of the C4 library that take arguments. */
const C4_FUNCTIONS: ReadonlySet<string> = new Set([
  "Index",
  "LastIndex",
  "SetIndex",
]);
const ARG_START: ReadonlySet<TokenType> = new Set([LParen, Comma, Equals]);
const NOT_TEXT: ReadonlySet<TokenType> = new Set([
  StringLiteral,
  SingleStringLiteral,
  NamedArgKey,
]);

class C4PumlParser extends CstParser {
  constructor() {
    super(allTokens, {
      recoveryEnabled: true,
      maxLookahead: 1,
      errorMessageProvider,
      skipValidations: skipGrammarValidations,
    });
    this.performSelfAnalysis();
  }

  // ── Entry point ────────────────────────────────────────────────────

  public pumlFile = this.RULE("pumlFile", () => {
    this.MANY(() => this.SUBRULE(this.diagram));
  });

  // ── @startuml [name] ... @enduml ──────────────────────────────────

  private diagram = this.RULE("diagram", () => {
    this.CONSUME(StartUml);
    this.OPTION(() => this.SUBRULE(this.diagramName));
    this.MANY(() => this.SUBRULE(this.statement));
    this.CONSUME(EndUml);
  });

  /** Token slot after `@startuml`. Three forms per grammar.md §6:
   *  bare identifier, quoted string, or path-like (we capture
   *  whichever form chevrotain sees here). */
  private diagramName = this.RULE("diagramName", () => {
    this.OR([
      { ALT: () => this.CONSUME(Identifier) },
      { ALT: () => this.CONSUME(StringLiteral) },
    ]);
  });

  // ── Statement ─────────────────────────────────────────────────────

  /**
   * One C4 macro invocation. Boundary macros open a `{ ... }` block;
   * everything else is `<keyword>( args )`. Layout macros use the
   * same `( args )` shape as relations — we disambiguate in the
   * visitor by the keyword.
   */
  private statement = this.RULE("statement", () => {
    this.OR([
      { ALT: () => this.SUBRULE(this.boundaryCall) },
      { ALT: () => this.SUBRULE(this.elementCall) },
      { ALT: () => this.SUBRULE(this.relationCall) },
      { ALT: () => this.SUBRULE(this.layoutCall) },
    ]);
  });

  // ── Element macros ────────────────────────────────────────────────

  private elementCall = this.RULE("elementCall", () => {
    this.SUBRULE(this.elementKeyword);
    this.CONSUME(LParen);
    this.SUBRULE(this.argList);
    this.CONSUME(RParen);
    // PlantUML draws `System(shop, "Shop") {` as nesting, but only with
    // the brace on the line of the call.
    this.OPTION({
      GATE: () => this.LA(1).startLine === this.LA(0).endLine,
      DEF: () => {
        this.CONSUME(LBrace);
        this.MANY(() => this.SUBRULE(this.statement));
        this.CONSUME(RBrace);
      },
    });
  });

  private elementKeyword = this.RULE("elementKeyword", () => {
    this.OR([
      // Container family (typically most frequent in C4 files)
      { ALT: () => this.CONSUME(Container) },
      { ALT: () => this.CONSUME(ContainerDb) },
      { ALT: () => this.CONSUME(ContainerQueue) },
      { ALT: () => this.CONSUME(ContainerExt) },
      { ALT: () => this.CONSUME(ContainerDbExt) },
      { ALT: () => this.CONSUME(ContainerQueueExt) },
      // Component family
      { ALT: () => this.CONSUME(Component) },
      { ALT: () => this.CONSUME(ComponentDb) },
      { ALT: () => this.CONSUME(ComponentQueue) },
      { ALT: () => this.CONSUME(ComponentExt) },
      { ALT: () => this.CONSUME(ComponentDbExt) },
      { ALT: () => this.CONSUME(ComponentQueueExt) },
      // System / Person (Context family)
      { ALT: () => this.CONSUME(System) },
      { ALT: () => this.CONSUME(SystemDb) },
      { ALT: () => this.CONSUME(SystemQueue) },
      { ALT: () => this.CONSUME(SystemExt) },
      { ALT: () => this.CONSUME(SystemDbExt) },
      { ALT: () => this.CONSUME(SystemQueueExt) },
      { ALT: () => this.CONSUME(Person) },
      { ALT: () => this.CONSUME(PersonExt) },
    ]);
  });

  // ── Boundary macros (open `{ ... }`) ─────────────────────────────

  private boundaryCall = this.RULE("boundaryCall", () => {
    this.SUBRULE(this.boundaryKeyword);
    this.CONSUME(LParen);
    this.SUBRULE(this.argList);
    this.CONSUME(RParen);
    // A boundary without a body (`Boundary(empty, "Empty")`) is legal
    // — it just holds nothing.
    this.OPTION(() => {
      this.CONSUME(LBrace);
      this.MANY(() => this.SUBRULE(this.statement));
      this.CONSUME(RBrace);
    });
  });

  private boundaryKeyword = this.RULE("boundaryKeyword", () => {
    this.OR([
      { ALT: () => this.CONSUME(SystemBoundary) },
      { ALT: () => this.CONSUME(ContainerBoundary) },
      { ALT: () => this.CONSUME(EnterpriseBoundary) },
      { ALT: () => this.CONSUME(Boundary) },
    ]);
  });

  // ── Relation macros (Rel / Rel_*, BiRel / BiRel_*, RelIndex_*) ───

  private relationCall = this.RULE("relationCall", () => {
    this.SUBRULE(this.relationKeyword);
    this.CONSUME(LParen);
    this.SUBRULE(this.argList);
    this.CONSUME(RParen);
  });

  private relationKeyword = this.RULE("relationKeyword", () => {
    this.OR([
      // Back-arrow + back-neighbor variants first (longest match)
      { ALT: () => this.CONSUME(RelBackNeighbor) },
      { ALT: () => this.CONSUME(RelBackDown) },
      { ALT: () => this.CONSUME(RelBackUp) },
      { ALT: () => this.CONSUME(RelBackLeft) },
      { ALT: () => this.CONSUME(RelBackRight) },
      { ALT: () => this.CONSUME(RelBack) },
      // Plain neighbor (no direction)
      { ALT: () => this.CONSUME(RelNeighbor) },
      // RelIndex family (mandatory $e_index positional, handled in visitor).
      // Longest variants first so longer matches win at parser level.
      { ALT: () => this.CONSUME(RelIndexBackNeighbor) },
      { ALT: () => this.CONSUME(RelIndexBack) },
      { ALT: () => this.CONSUME(RelIndexNeighbor) },
      { ALT: () => this.CONSUME(RelIndexDownLong) },
      { ALT: () => this.CONSUME(RelIndexUpLong) },
      { ALT: () => this.CONSUME(RelIndexLeftLong) },
      { ALT: () => this.CONSUME(RelIndexRightLong) },
      { ALT: () => this.CONSUME(RelIndexDown) },
      { ALT: () => this.CONSUME(RelIndexUp) },
      { ALT: () => this.CONSUME(RelIndexLeft) },
      { ALT: () => this.CONSUME(RelIndexRight) },
      { ALT: () => this.CONSUME(RelIndex) },
      // BiRel
      { ALT: () => this.CONSUME(BiRelNeighbor) },
      { ALT: () => this.CONSUME(BiRelDownLong) },
      { ALT: () => this.CONSUME(BiRelUpLong) },
      { ALT: () => this.CONSUME(BiRelLeftLong) },
      { ALT: () => this.CONSUME(BiRelRightLong) },
      { ALT: () => this.CONSUME(BiRelDown) },
      { ALT: () => this.CONSUME(BiRelUp) },
      { ALT: () => this.CONSUME(BiRelLeft) },
      { ALT: () => this.CONSUME(BiRelRight) },
      { ALT: () => this.CONSUME(BiRel) },
      // Directional shorthand + long-form
      { ALT: () => this.CONSUME(RelDownLong) },
      { ALT: () => this.CONSUME(RelUpLong) },
      { ALT: () => this.CONSUME(RelLeftLong) },
      { ALT: () => this.CONSUME(RelRightLong) },
      { ALT: () => this.CONSUME(RelDown) },
      { ALT: () => this.CONSUME(RelUp) },
      { ALT: () => this.CONSUME(RelLeft) },
      { ALT: () => this.CONSUME(RelRight) },
      // Generic `Rel_(…, "-UP->>")`
      { ALT: () => this.CONSUME(RelGeneric) },
      // Base
      { ALT: () => this.CONSUME(Rel) },
    ]);
  });

  // ── Layout hint macros (Lay_*) ──────────────────────────────────

  private layoutCall = this.RULE("layoutCall", () => {
    this.SUBRULE(this.layoutKeyword);
    this.CONSUME(LParen);
    this.SUBRULE(this.argList);
    this.CONSUME(RParen);
  });

  private layoutKeyword = this.RULE("layoutKeyword", () => {
    this.OR([
      { ALT: () => this.CONSUME(LayDistance) },
      { ALT: () => this.CONSUME(LayDownLong) },
      { ALT: () => this.CONSUME(LayUpLong) },
      { ALT: () => this.CONSUME(LayLeftLong) },
      { ALT: () => this.CONSUME(LayRightLong) },
      { ALT: () => this.CONSUME(LayDown) },
      { ALT: () => this.CONSUME(LayUp) },
      { ALT: () => this.CONSUME(LayLeft) },
      { ALT: () => this.CONSUME(LayRight) },
    ]);
  });

  // ── Argument list ────────────────────────────────────────────────

  /**
   * `( arg, arg, ... )` — positional values and / or `$name = value`
   * named args. Empty arg lists are legal (some opaque macros are
   * `LAYOUT_WITH_LEGEND()` etc.; they are pre-parse-stripped, but
   * the parser shouldn't blow up if one slips through).
   *
   * PlantUML takes empty arguments, in the middle (`Container(api,
   * "API", , "Description")`) and at the end (`Container(api, "API", )`).
   */
  private argList = this.RULE("argList", () => {
    this.OPTION(() => {
      this.SUBRULE(this.argument);
      this.MANY(() => {
        this.CONSUME(Comma);
        this.OPTION1(() => this.SUBRULE1(this.argument));
      });
    });
  });

  /**
   * `argument` discriminates named vs positional by lookahead at
   * `NamedArgKey` `=`. Named args may carry the same value forms as
   * positional ones (string / bare token / inline function call).
   */
  private argument = this.RULE("argument", () => {
    this.OR({
      ...ONE_TOKEN,
      DEF: [
        {
          GATE: () => this.LA(2).tokenType === Equals,
          ALT: () => this.SUBRULE(this.namedArg),
        },
        { ALT: () => this.SUBRULE(this.argValue) },
      ],
    });
  });

  private namedArg = this.RULE("namedArg", () => {
    this.CONSUME(NamedArgKey);
    this.CONSUME(Equals);
    // `$techn=` passes an empty value.
    this.OPTION(() => this.SUBRULE(this.argValue));
  });

  /**
   * `argValue` — an inline `Identifier(...)` call (sprites, shapes,
   * legend builders, `%version()`), or one or more atoms. Several
   * atoms in a row are an unquoted argument — `!unquoted procedure`
   * lets `Container(c2, Container 2 (new), Node.js)` go without quotes.
   */
  private argValue = this.RULE("argValue", () => {
    this.OR({
      ...ONE_TOKEN,
      DEF: [
        {
          // `Identifier(...)` — inline function call value (e.g.
          // `$index=Index()`, `$sprite=img:logo.png`, `RoundedBoxShape()`).
          GATE: () => this.LA(2).tokenType === LParen && this.isWholeCall(),
          ALT: () => this.SUBRULE(this.functionCallValue),
        },
        {
          ALT: () =>
            this.AT_LEAST_ONE({
              MAX_LOOKAHEAD: 1,
              GATE: () => this.isSameText(),
              DEF: () => this.SUBRULE(this.argAtom),
            }),
        },
      ],
    });
  });

  /** `(v2)` in an unquoted text: parentheses and commas are part of it. */
  private textInParens = this.RULE("textInParens", () => {
    this.CONSUME(LParen);
    this.MANY({
      MAX_LOOKAHEAD: 1,
      DEF: () =>
        this.OR({
          MAX_LOOKAHEAD: 1,
          DEF: [
            { ALT: () => this.SUBRULE(this.argAtom) },
            { ALT: () => this.CONSUME(PercentIdentifier) },
            { ALT: () => this.CONSUME(Comma) },
            { ALT: () => this.CONSUME(Equals) },
          ],
        }),
    });
    this.CONSUME(RParen);
  });

  /** `Index()` / `SetIndex(5)` are calls; `API (v2)`, and `Foo()` / `Foo(2)`
   *  of a function nobody defines, are texts. */
  private isWholeCall(): boolean {
    const name = this.LA(1);
    if (name.tokenType === PercentIdentifier) return true;
    let depth = 0;
    for (let k = 2; this.LA(k).tokenType !== EOF; k++) {
      const { tokenType } = this.LA(k);
      if (tokenType === LParen) depth++;
      else if (tokenType === RParen && --depth === 0) {
        const after = this.LA(k + 1).tokenType;
        return (
          (after === Comma || after === RParen) &&
          (k === 3 ? C4_VALUE_FUNCTIONS : C4_FUNCTIONS).has(name.image)
        );
      }
    }
    return true;
  }

  /**
   * Whether an unquoted text goes on. A `(` is part of it, but not after a
   * `$name` or a string that the argument starts with. A word with a `(` on a
   * new line, no comma before it, is the next call: the `)` of this one is
   * missing.
   */
  private isSameText(): boolean {
    if (this.LA(1).tokenType === LParen) {
      const isInText =
        this.LA(0).tokenType === StringLiteral &&
        !ARG_START.has(this.LA(-1).tokenType);
      return isInText || !NOT_TEXT.has(this.LA(0).tokenType);
    }
    if (this.LA(2).tokenType !== LParen) return true;
    const previous = this.LA(0);
    return (
      ARG_START.has(previous.tokenType) ||
      previous.endLine === this.LA(1).startLine
    );
  }

  private argAtom = this.RULE("argAtom", () => {
    this.OR([
      { ALT: () => this.CONSUME(StringLiteral) },
      { ALT: () => this.CONSUME(SingleStringLiteral) },
      { ALT: () => this.CONSUME(IntegerLiteral) },
      { ALT: () => this.CONSUME(Identifier) },
      // `$sprite=$img` / `$baseShape=$shape` variable references lex as
      // NamedArgKey, but semantically they are just bare values.
      { ALT: () => this.CONSUME(NamedArgKey) },
      { ALT: () => this.CONSUME(BareText) },
      // C4/PlantUML examples occasionally use aliases that are exact
      // macro keywords, e.g. `Component(Component, "Component")`.
      { ALT: () => this.SUBRULE(this.keywordArgValue) },
      { ALT: () => this.SUBRULE(this.textInParens) },
    ]);
  });

  private functionCallValue = this.RULE("functionCallValue", () => {
    this.OR([
      { ALT: () => this.CONSUME(Identifier) },
      { ALT: () => this.CONSUME(PercentIdentifier) },
    ]);
    this.CONSUME(LParen);
    this.SUBRULE(this.argList);
    this.CONSUME(RParen);
  });

  private keywordArgValue = this.RULE("keywordArgValue", () => {
    this.OR([
      // Element keywords.
      { ALT: () => this.CONSUME(Container) },
      { ALT: () => this.CONSUME(ContainerDb) },
      { ALT: () => this.CONSUME(ContainerQueue) },
      { ALT: () => this.CONSUME(ContainerExt) },
      { ALT: () => this.CONSUME(ContainerDbExt) },
      { ALT: () => this.CONSUME(ContainerQueueExt) },
      { ALT: () => this.CONSUME(Component) },
      { ALT: () => this.CONSUME(ComponentDb) },
      { ALT: () => this.CONSUME(ComponentQueue) },
      { ALT: () => this.CONSUME(ComponentExt) },
      { ALT: () => this.CONSUME(ComponentDbExt) },
      { ALT: () => this.CONSUME(ComponentQueueExt) },
      { ALT: () => this.CONSUME(System) },
      { ALT: () => this.CONSUME(SystemDb) },
      { ALT: () => this.CONSUME(SystemQueue) },
      { ALT: () => this.CONSUME(SystemExt) },
      { ALT: () => this.CONSUME(SystemDbExt) },
      { ALT: () => this.CONSUME(SystemQueueExt) },
      { ALT: () => this.CONSUME(Person) },
      { ALT: () => this.CONSUME(PersonExt) },

      // Boundary keywords.
      { ALT: () => this.CONSUME(Boundary) },
      { ALT: () => this.CONSUME(SystemBoundary) },
      { ALT: () => this.CONSUME(ContainerBoundary) },
      { ALT: () => this.CONSUME(EnterpriseBoundary) },

      // Relation keywords.
      { ALT: () => this.CONSUME(Rel) },
      { ALT: () => this.CONSUME(RelGeneric) },
      { ALT: () => this.CONSUME(RelDown) },
      { ALT: () => this.CONSUME(RelUp) },
      { ALT: () => this.CONSUME(RelLeft) },
      { ALT: () => this.CONSUME(RelRight) },
      { ALT: () => this.CONSUME(RelDownLong) },
      { ALT: () => this.CONSUME(RelUpLong) },
      { ALT: () => this.CONSUME(RelLeftLong) },
      { ALT: () => this.CONSUME(RelRightLong) },
      { ALT: () => this.CONSUME(RelBack) },
      { ALT: () => this.CONSUME(RelBackDown) },
      { ALT: () => this.CONSUME(RelBackUp) },
      { ALT: () => this.CONSUME(RelBackLeft) },
      { ALT: () => this.CONSUME(RelBackRight) },
      { ALT: () => this.CONSUME(RelNeighbor) },
      { ALT: () => this.CONSUME(RelBackNeighbor) },
      { ALT: () => this.CONSUME(BiRel) },
      { ALT: () => this.CONSUME(BiRelDown) },
      { ALT: () => this.CONSUME(BiRelUp) },
      { ALT: () => this.CONSUME(BiRelLeft) },
      { ALT: () => this.CONSUME(BiRelRight) },
      { ALT: () => this.CONSUME(BiRelNeighbor) },
      { ALT: () => this.CONSUME(BiRelDownLong) },
      { ALT: () => this.CONSUME(BiRelUpLong) },
      { ALT: () => this.CONSUME(BiRelLeftLong) },
      { ALT: () => this.CONSUME(BiRelRightLong) },
      { ALT: () => this.CONSUME(RelIndex) },
      { ALT: () => this.CONSUME(RelIndexBack) },
      { ALT: () => this.CONSUME(RelIndexNeighbor) },
      { ALT: () => this.CONSUME(RelIndexBackNeighbor) },
      { ALT: () => this.CONSUME(RelIndexDown) },
      { ALT: () => this.CONSUME(RelIndexUp) },
      { ALT: () => this.CONSUME(RelIndexLeft) },
      { ALT: () => this.CONSUME(RelIndexRight) },
      { ALT: () => this.CONSUME(RelIndexDownLong) },
      { ALT: () => this.CONSUME(RelIndexUpLong) },
      { ALT: () => this.CONSUME(RelIndexLeftLong) },
      { ALT: () => this.CONSUME(RelIndexRightLong) },

      // Layout keywords.
      { ALT: () => this.CONSUME(LayDown) },
      { ALT: () => this.CONSUME(LayUp) },
      { ALT: () => this.CONSUME(LayLeft) },
      { ALT: () => this.CONSUME(LayRight) },
      { ALT: () => this.CONSUME(LayDownLong) },
      { ALT: () => this.CONSUME(LayUpLong) },
      { ALT: () => this.CONSUME(LayLeftLong) },
      { ALT: () => this.CONSUME(LayRightLong) },
      { ALT: () => this.CONSUME(LayDistance) },
    ]);
  });
}

export const c4PumlParser = new C4PumlParser();
export type { C4PumlParser };
