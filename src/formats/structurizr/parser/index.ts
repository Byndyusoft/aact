/**
 * Public entry point for the Structurizr DSL chevrotain parser.
 *
 *   parseSource(text, filePath)
 *     → tokenise → parse → CST → AST → Model
 *     → LoadResult
 *
 * Today's grammar coverage matches `parser.ts` (workspace + model +
 * elements + body statements + directives + explicit relationships).
 * Remaining grammar.md surface area lands incrementally.
 */

import type { IToken } from "chevrotain";

import type { ModelIssue } from "../../../model";
import { buildModel } from "../../../model";
import { knownPosition } from "../../_shared/includeMap";
import type { LoadResult } from "../../types";
import { parseStructurizrDsl, physicalLineStarts } from "./parser";
import type {
  ArchetypeAlias,
  HardRemovedError,
  OpaqueBlock,
  ParsedInfoBlock,
} from "./preParse";
import {
  extractAndApplyArchetypes,
  findHardRemovedTokens,
  normalizeKeywordCase,
  stripDeploymentBlocks,
  stripInlineDirectives,
  stripOpaqueBlocks,
} from "./preParse";
import type { Replacement, RewrittenSource } from "./rewriteMap";
import { remapLexError, remapRange, remapTokens, rewrite } from "./rewriteMap";
import {
  LBrace,
  RBrace,
  StructurizrLexer,
  UnterminatedBlockComment,
  UnterminatedTextBlock,
} from "./tokens";
import { toModel } from "./toModel";
import { buildAst } from "./visitor";

export interface ChevrotainParseError {
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export interface ChevrotainParseResult extends LoadResult {
  /** Lexer + parser errors plus hard-removed-construct rejections.
   *  Empty on a clean parse. */
  readonly parseErrors: readonly ChevrotainParseError[];
  /** Opaque workspace blocks (views/styles/configuration/branding/
   *  terminology/themes/archetypes) that were skipped during parsing.
   *  They are preserved here so a future writer can reinsert them
   *  verbatim. */
  readonly opaqueBlocks: readonly OpaqueBlock[];
  /** Deployment-family blocks (deploymentEnvironment/deploymentNode/
   *  …) skipped because aact does not model deployment topology yet.
   *  Each one carries the construct name and a hint so the CLI can
   *  show an info-level "N deployment blocks ignored" summary. */
  readonly infoBlocks: readonly ParsedInfoBlock[];
  /** Archetype aliases extracted from `archetypes { ... }`. Already
   *  applied to the token stream during pre-parse (alias → base
   *  keyword substitution + defaults merged onto resulting elements).
   *  Exposed for diagnostics and downstream tooling. */
  readonly archetypeAliases: ReadonlyMap<string, ArchetypeAlias>;
}

/**
 * Parse a Structurizr DSL source string. `filePath` is recorded on
 * every `SourceLocation` for downstream diagnostics; it does NOT need
 * to exist on disk.
 *
 * Returns the produced `Model` and an aggregated error list. Lexer
 * and parser errors do not throw; they are returned so the caller can
 * surface diagnostics in one pass.
 */
export const parseSource = (
  text: string,
  filePath: string,
): ChevrotainParseResult => {
  try {
    return parseChecked(text, filePath);
  } catch (error) {
    // The parser, the AST builder and toModel all recurse once per
    // nesting level. `MAX_NESTING_DEPTH` keeps realistic input far from
    // the stack limit; this is the backstop for anything that slips
    // past it, so the user sees what went wrong instead of a bare
    // "Maximum call stack size exceeded".
    if (error instanceof RangeError && /call stack/iu.test(error.message)) {
      return failedParse({
        message: `The workspace is nested too deeply to load (stack overflow). Flatten nested groups or elements.`,
      });
    }
    throw error;
  }
};

/**
 * Deepest `{ … }` nesting aact accepts. Real workspaces stay within a
 * dozen levels (workspace → model → group → system → container →
 * component); hundreds of nested groups are generated or broken input,
 * and they would overflow the recursive parser.
 */
export const MAX_NESTING_DEPTH = 100;

const failedParse = (error: ChevrotainParseError): ChevrotainParseResult => ({
  model: buildModel({ elements: [], boundaries: [], rootBoundaryNames: [] })
    .model,
  issues: [],
  parseErrors: [error],
  opaqueBlocks: [],
  infoBlocks: [],
  archetypeAliases: new Map(),
});

/** The first `{` that opens a block deeper than `MAX_NESTING_DEPTH`. */
const tooDeep = (tokens: readonly IToken[]): IToken | undefined => {
  let depth = 0;
  for (const token of tokens) {
    if (token.tokenType === LBrace) {
      depth += 1;
      if (depth > MAX_NESTING_DEPTH) return token;
    } else if (token.tokenType === RBrace) {
      depth = Math.max(0, depth - 1);
    }
  }
  return undefined;
};

const parseChecked = (
  text: string,
  filePath: string,
): ChevrotainParseResult => {
  // Pre-lexer rewrite: join backslash-newline continuations into one
  // logical line (reference `StructurizrDslParser.preProcessLines`) and
  // expand `${NAME}` substitutions from `!const` / `!var`
  // (`STRING_SUBSTITUTION_PATTERN`). The rewrite keeps a position map
  // so every token and range is moved back onto the original text
  // before anything downstream turns it into a SourceLocation.
  const source = preLexRewrite(text);
  const lexed = StructurizrLexer.tokenize(source.text);
  const unterminated = lexed.tokens.filter(isUnterminated);
  const lex =
    unterminated.length === 0
      ? lexed
      : { ...lexed, tokens: lexed.tokens.filter((t) => !isUnterminated(t)) };
  const deep = tooDeep(lex.tokens);
  if (deep) {
    const at = remapLexError(
      {
        offset: deep.startOffset,
        line: deep.startLine,
        column: deep.startColumn,
        length: 1,
        message: "",
      },
      source,
    );
    return failedParse({
      message: `Blocks are nested more than ${MAX_NESTING_DEPTH} levels deep here; aact stops at ${MAX_NESTING_DEPTH} to avoid overflowing the parser. Flatten the nested groups or elements.`,
      line: at.line ?? undefined,
      column: at.column ?? undefined,
    });
  }

  // Pre-parse passes in order:
  //   1. Normalise keyword case — rewrite lowercase keyword spellings
  //      (`softwaresystem`, …) from Identifier back to canonical
  //      keyword tokens so the grammar matches the reference parser's
  //      case-insensitive dispatch.
  //   2. Extract `archetypes { … }` alias declarations and substitute
  //      every alias-as-kind usage with the resolved base keyword.
  //      Runs BEFORE opaque stripping so the archetypes-block contents
  //      are still readable; the block itself is stripped by the next
  //      pass.
  //   3. Strip opaque workspace blocks (views/styles/archetypes/…) so
  //      their inner tokens never reach the parser.
  //   4. Strip deployment-family blocks — recognised but not modelled.
  //   5. Strip inline `!docs` / `!decisions` / `!adrs` directives.
  //      Runs on rewritten positions, where a continued line is still
  //      one logical line.
  //   6. Move token positions back onto the original text.
  //   7. Convert hard-removed tokens (`!ref`/`enterprise`/…) into
  //      explicit errors with replacement hints.
  const normalizedTokens = normalizeKeywordCase(lex.tokens);
  const archetyped = extractAndApplyArchetypes(normalizedTokens);
  const stripped = stripOpaqueBlocks(archetyped.tokens, filePath);
  const deployment = stripDeploymentBlocks(stripped.tokens, filePath);
  const inlineStripped = stripInlineDirectives(deployment.tokens);
  const remapped = remapTokens(inlineStripped, source);
  // Logical-line starts, decided on rewritten positions (where a
  // continued line is one line) and carried over to the remapped
  // tokens, which keep their order.
  const logicalStarts = physicalLineStarts(inlineStripped);
  const lineStarts = new Set<IToken>(
    remapped.filter((_, i) => logicalStarts.has(inlineStripped[i])),
  );
  const hardRemoved = findHardRemovedTokens(remapped, filePath);
  const opaqueBlocks = stripped.blocks.map((b) => ({
    ...b,
    range: remapRange(b.range, source),
  }));
  const infoBlocks = deployment.blocks.map((b) => ({
    ...b,
    range: remapRange(b.range, source),
  }));

  const { cst, errors: parserErrors } = parseStructurizrDsl(
    hardRemoved.tokens,
    lineStarts,
  );

  const parseErrors: ChevrotainParseError[] = [];
  for (const err of lex.errors.map((e) => remapLexError(e, source))) {
    // Lex errors inside an opaque block (e.g. `*` in `include *` inside
    // `views { ... }`) are noise — the block is dropped before parsing,
    // so we drop the diagnostic too.
    if (isInsideOpaqueBlock(err, opaqueBlocks)) continue;
    parseErrors.push({
      message: err.message,
      line: err.line ?? undefined,
      column: err.column ?? undefined,
    });
  }
  for (const token of unterminated) {
    const err = remapLexError(
      {
        offset: token.startOffset,
        line: token.startLine,
        column: token.startColumn,
        length: token.image.length,
        message: unterminatedMessage(token),
      },
      source,
    );
    parseErrors.push({
      message: err.message,
      line: err.line ?? undefined,
      column: err.column ?? undefined,
    });
  }
  for (const e of hardRemoved.errors) {
    parseErrors.push(hardRemovedToParseError(e));
  }
  for (const err of parserErrors as readonly {
    message?: string;
    token?: { startLine?: number; startColumn?: number };
  }[]) {
    // An unterminated comment / text block swallows the rest of the
    // file, so "expected `}` at end of input" just repeats that error.
    if (unterminated.length > 0 && !knownPosition(err.token?.startLine)) {
      continue;
    }
    parseErrors.push({
      message: err.message ?? "Parser error",
      line: err.token?.startLine,
      column: err.token?.startColumn,
    });
  }

  const workspace = buildAst(cst, filePath);
  const loadResult = toModel(workspace);
  const opaqueIssues = unsupportedOpaqueIssues(opaqueBlocks);

  return {
    model: loadResult.model,
    issues: [...loadResult.issues, ...opaqueIssues],
    parseErrors,
    opaqueBlocks,
    infoBlocks,
    archetypeAliases: archetyped.aliasMap,
  };
};

const isUnterminated = (token: IToken): boolean =>
  token.tokenType === UnterminatedBlockComment ||
  token.tokenType === UnterminatedTextBlock;

const unterminatedMessage = (token: IToken): string =>
  token.tokenType === UnterminatedBlockComment
    ? "Unterminated block comment: `/*` is never closed with `*/`; everything after it was ignored."
    : 'Unterminated text block: `"""` is never closed with `"""`; everything after it was ignored.';

const unsupportedOpaqueIssues = (
  blocks: readonly OpaqueBlock[],
): ModelIssue[] =>
  blocks
    .filter((block) => isSelectorBlock(block.name))
    .map((block) => ({
      kind: "loader-warning" as const,
      source: "structurizr",
      code: "selector-body-not-applied",
      message: `${block.name} selector body was parsed as opaque and not applied to the aact Model.`,
    }));

const isSelectorBlock = (name: string): boolean =>
  name === "!element" ||
  name === "!elements" ||
  name === "!relationship" ||
  name === "!relationships";

const SUBSTITUTION = /\$\{([a-zA-Z0-9_.-]+)\}/g;
const CONTINUATION = /\\\r?\n[ \t]*/g;
const CONST_OR_VAR =
  /!(?:const|var)\s+([a-zA-Z0-9_.-]+)\s+(?:"""([\s\S]*?)"""|"((?:[^"\\]|\\.)*)")/g;
/** `!const NAME value` with an unquoted value. */
const CONST_OR_VAR_BARE = /!(?:const|var)[ \t]+([\w.-]+)[ \t]+([^\s"{}]+)/g;
/** A `//` or `#` comment line — the reference never continues one. */
const COMMENT_LINE = /^[ \t]*(?:\/\/|#)/;

/** `\`-newline continuations outside comment lines. */
const continuations = (text: string): RegExpExecArray[] =>
  [...text.matchAll(CONTINUATION)].filter((m) => {
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    return !COMMENT_LINE.test(text.slice(lineStart, m.index));
  });

/**
 * Collect the rewrites the lexer needs, as replacements on the
 * original text:
 *
 *  - every `\`-newline-indent continuation becomes one space, so the
 *    continued lines read as one logical line (the reference strips
 *    the indent; the space keeps `softwareSystem\` + `"X"` two tokens);
 *  - every `${NAME}` with a known `!const` / `!var` value becomes that
 *    value. Values may reference other names and are resolved
 *    recursively; a cyclic or unknown reference stays verbatim, as in
 *    the reference parser, for the grammar to error on.
 *
 * Declarations are collected from the whole file (on the continuation-
 * joined text, so a declaration split across lines still counts).
 */
const preLexRewrite = (text: string): RewrittenSource => {
  const continued = continuations(text);
  const joined = rewrite(
    text,
    continued.map((m) => ({
      start: m.index,
      end: m.index + m[0].length,
      text: " ",
    })),
  ).text;
  const table = new Map<string, string>();
  const declarations = [
    ...[...joined.matchAll(CONST_OR_VAR)].map((m) => ({
      at: m.index,
      name: m[1],
      value: m[2] ?? m[3],
    })),
    ...[...joined.matchAll(CONST_OR_VAR_BARE)].map((m) => ({
      at: m.index,
      name: m[1],
      value: m[2],
    })),
  ].sort((x, y) => x.at - y.at);
  for (const d of declarations) table.set(d.name, d.value);
  const resolve = (value: string, seen: ReadonlySet<string>): string =>
    value.replaceAll(SUBSTITUTION, (raw, name: string) => {
      const next = table.get(name);
      if (next === undefined || seen.has(name)) return raw;
      return resolve(next, new Set([...seen, name]));
    });

  const replacements: Replacement[] = [];
  for (const m of continued) {
    replacements.push({
      start: m.index,
      end: m.index + m[0].length,
      text: " ",
    });
  }
  for (const m of text.matchAll(SUBSTITUTION)) {
    const value = table.get(m[1]);
    if (value === undefined) continue;
    replacements.push({
      start: m.index,
      end: m.index + m[0].length,
      text: resolve(value, new Set([m[1]])),
    });
  }
  replacements.sort((x, y) => x.start - y.start);
  return rewrite(text, replacements);
};

const hardRemovedToParseError = (
  e: HardRemovedError,
): ChevrotainParseError => ({
  message: `\`${e.construct}\` is no longer supported. ${e.hint}`,
  line: e.range.start.line,
  column: e.range.start.col,
});

const isInsideOpaqueBlock = (
  err: { offset?: number; line?: number | null },
  blocks: readonly OpaqueBlock[],
): boolean => {
  if (typeof err.offset === "number") {
    return blocks.some(
      (b) =>
        err.offset! >= b.range.start.offset && err.offset! < b.range.end.offset,
    );
  }
  if (typeof err.line === "number") {
    return blocks.some(
      (b) => err.line! >= b.range.start.line && err.line! <= b.range.end.line,
    );
  }
  return false;
};
