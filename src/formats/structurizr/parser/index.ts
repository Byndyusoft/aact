/**
 * Public entry point for the Structurizr DSL chevrotain parser.
 *
 *   parseSource(text, filePath)
 *     → tokenise → parse → CST → AST → Model
 *     → LoadResult
 *
 * Grammar coverage matches `parser.ts` (workspace + model +
 * elements + body statements + directives + explicit relationships).
 */

import type { IToken, TokenType } from "chevrotain";
import { tokenMatcher } from "chevrotain";

import type { Model, ModelIssue, SourceLocation } from "../../../model";
import { buildModel } from "../../../model";
import { knownPosition } from "../../_shared/includeMap";
import type { LoadResult } from "../../types";
import { COMMENT_LINE, quotedAndComments, statementStart } from "./comments";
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
  foldSelectorHeaders,
  normalizeKeywordCase,
  stripDeploymentBlocks,
  stripInlineDirectives,
  stripOpaqueBlocks,
} from "./preParse";
import type { Replacement, RewrittenSource } from "./rewriteMap";
import { remapLexError, remapRange, remapTokens, rewrite } from "./rewriteMap";
import {
  blockIndent,
  escapeForQuotes,
  unwrapTextBlock,
  WORD_PART,
} from "./strings";
import {
  Equals,
  Group,
  Identifier,
  LBrace,
  Person,
  Perspectives,
  Properties,
  RBrace,
  SoftwareSystem,
  StringLiteral,
  StructurizrLexer,
  UnterminatedBlockComment,
  UnterminatedTextBlock,
  Value,
  Word,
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

/** What the workspace in the text extends. */
export interface ExtendedWorkspaces {
  /** DSL workspaces placed in the text before it. */
  readonly parents?: number;
  /** Model of the JSON workspace at the root of the chain. */
  readonly base?: Model;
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
  extended: ExtendedWorkspaces = {},
): ChevrotainParseResult => {
  try {
    return parseChecked(text, filePath, extended);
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
  extended: ExtendedWorkspaces,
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
  //   1b. Fold selector headers (`!elements <expression>`) into one token.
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
  const folded = foldSelectorHeaders(normalizedTokens, source.text, filePath);
  const archetyped = extractAndApplyArchetypes(folded.tokens);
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
  const skipped = [
    ...opaqueBlocks.map((b) => b.range),
    ...folded.headers.map((range) => remapRange(range, source)),
  ];
  const infoBlocks = deployment.blocks.map((b) => ({
    ...b,
    range: remapRange(b.range, source),
  }));

  const { cst, errors: parserErrors } = parseStructurizrDsl(
    hardRemoved.tokens,
    lineStarts,
    extended.parents,
  );

  const parseErrors: ChevrotainParseError[] = [];
  for (const err of lex.errors.map((e) => remapLexError(e, source))) {
    // Lex errors inside an opaque block (e.g. `*` in `include *` inside
    // `views { ... }`) are noise — the block is dropped before parsing,
    // so we drop the diagnostic too.
    if (isInside(err, skipped)) continue;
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
  const misplaced = findMisplacedComment(hardRemoved.tokens, lineStarts);
  if (misplaced) parseErrors.push(misplacedComment(misplaced));
  for (const err of parserErrors as readonly {
    message?: string;
    token?: Partial<IToken>;
  }[]) {
    // An unterminated comment / text block swallows the rest of the
    // file, so "expected `}` at end of input" just repeats that error.
    if (unterminated.length > 0 && !knownPosition(err.token?.startLine)) {
      continue;
    }
    const explained = explainParserError(err, hardRemoved.tokens);
    // The parser recovers and trips over the same word again.
    const isRepeated = parseErrors.some(
      (e) => e.line === explained.line && e.column === explained.column,
    );
    if (!isRepeated) parseErrors.push(explained);
  }

  // The tree of a source with errors has holes the visitor may trip over;
  // the errors themselves are what the user needs to see.
  let loadResult: ReturnType<typeof toModel>;
  try {
    loadResult = toModel(buildAst(cst, filePath), extended.base);
  } catch (error) {
    if (parseErrors.length === 0) throw error;
    return { ...failedParse(parseErrors[0]), parseErrors };
  }

  return {
    ...loadResult,
    issues: [
      ...loadResult.issues,
      ...undeclaredConstants(source.undeclared, loadResult.model),
      ...commentsReadAsValues(hardRemoved.tokens),
    ],
    parseErrors,
    opaqueBlocks,
    infoBlocks,
    archetypeAliases: archetyped.aliasMap,
  };
};

/** The reference also looks a name up in the environment. aact does not, so
 *  that a model never depends on the machine; views and styles, which it
 *  does not read, are left out. */
const undeclaredConstants = (
  names: ReadonlySet<string>,
  model: Model,
): ModelIssue[] => {
  if (names.size === 0) return [];
  const text = JSON.stringify(model, (key, value: unknown) =>
    key === "sourceLocation" ? undefined : value,
  );
  return [...names]
    .filter((name) => text.includes(`\${${name}}`))
    .map((name) => ({
      kind: "loader-warning",
      source: "structurizr",
      code: "constant-not-declared",
      message: `\${${name}} is not declared with !const or !var and stays as written. aact does not read environment variables; declare the constant in the workspace.`,
    }));
};

/**
 * The `{` without a `}`. The one left over is always the outermost, so the
 * indentation decides: a `}` further left than the line it would close
 * belongs to a block around it.
 */
const findUnclosed = (tokens: readonly IToken[]): IToken | undefined => {
  const indents = new Map<number | undefined, number>();
  const open: IToken[] = [];
  const indentOf = (t: IToken): number => indents.get(t.startLine) ?? 0;
  let suspect: IToken | undefined;
  for (const token of tokens) {
    if (!indents.has(token.startLine))
      indents.set(token.startLine, token.startColumn ?? 0);
    if (token.tokenType === LBrace) open.push(token);
    if (token.tokenType !== RBrace) continue;
    const opened = open.pop();
    if (opened && indentOf(token) < indentOf(opened)) suspect ??= opened;
  }
  return open.length > 0 ? (suspect ?? open.at(-1)) : undefined;
};

const isCommentWord = ({ tokenType, image }: IToken): boolean =>
  tokenType === Word && isComment(image);

const misplacedComment = (token: IToken): ChevrotainParseError => ({
  message: `\`${/^(?:#|\/.)/u.exec(token.image)![0]}\` starts a comment only at the start of a line; here it is a value, as in Structurizr. Put the comment on a line of its own.`,
  line: token.startLine,
  column: token.startColumn,
});

/** A `#` or `//` on its own is hardly meant as a value: Structurizr takes
 *  `person "A" # buyer` for a description and a tag, and says nothing. */
const commentsReadAsValues = (tokens: readonly IToken[]): ModelIssue[] =>
  tokens
    .filter((t) => t.tokenType === Word && /^(?:#|\/\/)$/u.test(t.image))
    .map(({ image, startLine }) => ({
      kind: "loader-warning",
      source: "structurizr",
      code: "comment-read-as-value",
      message: `Line ${startLine}: \`${image}\` behind a statement starts no comment, so Structurizr and aact read it and the words after it as values. Put the comment on a line of its own.`,
    }));

/** The most values after the keyword, and after the first word of a line in
 *  `properties` and `perspectives`. The grammar takes more, and would read
 *  `person "A" # the buyer` as a person described as "#". */
const MOST_VALUES = new Map<TokenType, number>([
  [Person, 3],
  [SoftwareSystem, 3],
  [Group, 1],
  [Properties, 1],
  [Perspectives, 2],
]);

/** A comment behind a declaration that has more values with it than
 *  Structurizr accepts. */
const findMisplacedComment = (
  tokens: readonly IToken[],
  lineStarts: ReadonlySet<IToken>,
): IToken | undefined => {
  if (!tokens.some((token) => isCommentWord(token))) return undefined;
  let block: TokenType | undefined;
  let most: number | undefined;
  let values = 0;
  let comment: IToken | undefined;
  for (const [i, token] of tokens.entries()) {
    const prev = i > 0 ? tokens[i - 1] : undefined;
    if (token.tokenType === LBrace) {
      block = prev && lineStarts.has(prev) ? prev.tokenType : undefined;
    } else if (token.tokenType === RBrace) block = undefined;
    if (lineStarts.has(token) || prev?.tokenType === Equals) {
      const isPair = block === Properties || block === Perspectives;
      most = MOST_VALUES.get(isPair ? block! : token.tokenType);
      values = 0;
      comment = undefined;
    } else if (!tokenMatcher(token, Value)) most = undefined;
    else if (most !== undefined) {
      values += 1;
      if (isCommentWord(token)) comment ??= token;
      if (comment && values > most) return comment;
    }
  }
  return undefined;
};

/** Chevrotain's message, unless the usual cause can be named. */
const explainParserError = (
  error: { readonly message?: string; readonly token?: Partial<IToken> },
  tokens: readonly IToken[],
): ChevrotainParseError => {
  const { token } = error;
  const at = (
    { startLine, startColumn }: Partial<IToken>,
    message: string,
  ): ChevrotainParseError => ({
    message,
    line: startLine,
    column: startColumn,
  });
  if (!knownPosition(token?.startLine)) {
    const unclosed = findUnclosed(tokens);
    if (unclosed) return at(unclosed, "`{` opened here is never closed.");
  }
  // The comment behind a statement, or the word in it that is one too many.
  const index = tokens.findIndex((t) => t.startOffset === token?.startOffset);
  for (let i = index; i >= 0 && tokens[i].endLine === token?.startLine; i--) {
    if (isCommentWord(tokens[i])) return misplacedComment(tokens[i]);
  }
  // `softwareSytem "Shop"`: the parser stops at either word.
  const pair = [index - 1, index]
    .map((i) => [tokens.at(Math.max(i, 0)), tokens.at(i + 1)] as const)
    .find(
      ([word, text]) =>
        (word?.tokenType === Identifier || word?.tokenType === Word) &&
        text?.tokenType === StringLiteral &&
        word.startLine === text.startLine,
    );
  if (index !== -1 && pair?.[0]) {
    return at(pair[0], `Unknown keyword \`${pair[0].image}\`.`);
  }
  const message = error.message ?? "Parser error";
  // Chevrotain lists every token sequence it would take, hundreds of them.
  return at(
    token ?? {},
    /possible Token sequences/.test(message) && token?.image
      ? `Unexpected \`${token.image}\`.`
      : message,
  );
};

const isUnterminated = (token: IToken): boolean =>
  token.tokenType === UnterminatedBlockComment ||
  token.tokenType === UnterminatedTextBlock;

const unterminatedMessage = (token: IToken): string =>
  token.tokenType === UnterminatedBlockComment
    ? "Unterminated block comment: `/*` is never closed with `*/`; everything after it was ignored."
    : 'Unterminated text block: `"""` is never closed with `"""`; everything after it was ignored.';

const SUBSTITUTION = /\$\{([a-zA-Z0-9_.-]+)\}/g;
const CONTINUATION = /\\\r?\n[ \t]*/g;
const CONST_OR_VAR = new RegExp(
  [
    /!(?:const|var)\s+"?([\w.-]+)"?\s+/,
    /(?:"""([\s\S]*?)"""|"((?:[^"\\]|\\"|\\(?!"))*)")/,
  ]
    .map(({ source }) => source)
    .join(""),
  "gi",
);
/** `!const NAME value` with an unquoted value. */
const CONST_OR_VAR_BARE = new RegExp(
  String.raw`!(?:const|var)[ \t]+"?([\w.-]+)"?[ \t]+((?!")(?:${WORD_PART})+)`,
  "gi",
);

interface Declaration {
  readonly at: number;
  readonly name: string;
  readonly value: string;
  /** `value` as it is written inside `"…"`. */
  readonly quoted: string;
}

/** Tells, for offsets asked in rising order, the comment, `"…"` or `"""`
 *  block around each. One pass over the text, however many are asked. */
export const quoteFinder = (text: string): ((offset: number) => string) => {
  const spans = quotedAndComments(text);
  let span = spans.next();
  return (offset) => {
    while (!span.done && span.value.end <= offset) span = spans.next();
    return !span.done && span.value.start < offset
      ? text.slice(span.value.start, span.value.end)
      : "";
  };
};

const isComment = (span: string): boolean => /^(?:\/\/|#|\/\*)/.test(span);

const OPERATOR = /^(?:->|-\/>|--\w[\w-]*->|=)/;
const REST_OF_WORD = /(?:\\(?!\r?\n)|[^\s{}\\]|\{[^\s"{}]+\})*/y;

/** Where the unquoted word around the `${NAME}` at `offset` starts and ends.
 *  An arrow or `=` written against it is not part of it. */
const wordAround = (
  text: string,
  offset: number,
): { readonly start: number; readonly end: number } => {
  let start = offset;
  while (start > 0 && !/[\s"{]/u.test(text[start - 1])) {
    if (text[start - 1] === "}") {
      const open = text.lastIndexOf("{", start - 1);
      if (open === -1 || !/^\{[^\s"{}]+$/u.test(text.slice(open, start - 1)))
        break;
      start = open;
    } else start -= 1;
  }
  const operator = OPERATOR.exec(text.slice(start, offset));
  REST_OF_WORD.lastIndex = offset;
  REST_OF_WORD.exec(text);
  return {
    start: start + (operator?.[0].length ?? 0),
    end: REST_OF_WORD.lastIndex,
  };
};

/** A word as it is written inside `"…"`. */
const withQuotesEscaped = (word: string): string =>
  word.replaceAll(/(?<!\\)"/g, String.raw`\"`);

const WHOLE_WORD = new RegExp(`^(?!")(?:${WORD_PART})+$`);

/** Whether the lexer reads `text` as one token when it is not quoted, and
 *  the same way as when it is. */
const isOneToken = (text: string): boolean => {
  const operator = OPERATOR.exec(text)?.[0];
  if (operator !== undefined) return operator === text;
  return (
    /^[{}]$/.test(text) ||
    (WHOLE_WORD.test(text) && !text.includes("\\") && !isComment(text))
  );
};

/** More text than any workspace has: `!var A "${A}${A}"` repeated doubles
 *  it each time. A name past the limit stays as written. */
const MAX_SUBSTITUTED = 5_000_000;

/** `\`-newline continuations outside comment lines. */
const continuations = (text: string): RegExpExecArray[] =>
  [...text.matchAll(CONTINUATION)].filter((m) => {
    const lineStart = text.lastIndexOf("\n", m.index) + 1;
    return !COMMENT_LINE.test(text.slice(lineStart, m.index));
  });

/** The text with continued lines joined and `${NAME}` replaced. */
export const expandedText = (text: string): string => preLexRewrite(text).text;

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
 *    the reference parser. The reference substitutes within a token, so
 *    an unquoted word stays one: it is quoted when its value needs that.
 *
 * A name has the value last given to it above the line, so a workspace
 * that extends another does not change what its parent says; one declared
 * only further down counts too. Declarations are read from the
 * continuation-joined text, so one split across lines still counts.
 */
const preLexRewrite = (
  text: string,
): RewrittenSource & { readonly undeclared: ReadonlySet<string> } => {
  const continued = continuations(text);
  const replacements = continued.map((m): Replacement => ({
    start: m.index,
    end: m.index + m[0].length,
    text: " ",
  }));
  const joined = rewrite(text, replacements).text;
  const table = new Map<string, Declaration[]>();
  const declarations = [
    ...[...joined.matchAll(CONST_OR_VAR)].map((m): Declaration => {
      const block = m.at(2);
      const value =
        block === undefined ? m[3] : unwrapTextBlock(`"""${block}"""`);
      return {
        at: m.index,
        name: m[1],
        value,
        quoted: block === undefined ? value : escapeForQuotes(value),
      };
    }),
    ...[...joined.matchAll(CONST_OR_VAR_BARE)].map((m): Declaration => ({
      at: m.index,
      name: m[1],
      value: m[2],
      quoted: withQuotesEscaped(m[2]),
    })),
  ].sort((x, y) => x.at - y.at);
  const joinedAround = quoteFinder(joined);
  for (const declaration of declarations) {
    // In a comment, a text block or a value it is only text.
    if (
      joinedAround(declaration.at) !== "" ||
      statementStart(joined, declaration.at) === undefined
    )
      continue;
    const values = table.get(declaration.name);
    if (values) values.push(declaration);
    else table.set(declaration.name, [declaration]);
  }
  const valueAt = (name: string, at: number): Declaration | undefined => {
    const values = table.get(name);
    return values?.findLast((v) => v.at < at) ?? values?.[0];
  };
  // What a value refers to is what it meant where the value was given.
  const resolved = new Map<Declaration, Record<"value" | "quoted", string>>();
  const resolving = new Set<Declaration>();
  const resolve = (
    declaration: Declaration,
  ): Record<"value" | "quoted", string> | undefined => {
    const known = resolved.get(declaration);
    if (known) return known;
    if (resolving.has(declaration)) return undefined;
    resolving.add(declaration);
    let size = 0;
    const expand = (form: "value" | "quoted"): string =>
      declaration[form].replaceAll(SUBSTITUTION, (raw, name: string) => {
        const next = valueAt(name, declaration.at);
        const text = next && resolve(next)?.[form];
        if (text === undefined || size + text.length > MAX_SUBSTITUTED)
          return raw;
        size += text.length;
        return text;
      });
    const result = { value: expand("value"), quoted: expand("quoted") };
    resolving.delete(declaration);
    resolved.set(declaration, result);
    return result;
  };
  // In order, so a long chain of redefinitions needs no deep recursion.
  for (const declaration of declarations) resolve(declaration);
  // Joining shortened the text by this much before each offset.
  let shift = 0;
  let joins = 0;
  const joinedOffset = (offset: number): number => {
    for (; joins < continued.length; joins++) {
      if (continued[joins].index >= offset) break;
      shift += continued[joins][0].length - 1;
    }
    return offset - shift;
  };

  const quotesAround = quoteFinder(text);
  const undeclared = new Set<string>();
  let inserted = 0;
  let wordEnd = 0;
  for (const m of text.matchAll(SUBSTITUTION)) {
    const at = joinedOffset(m.index);
    const around = quotesAround(m.index);
    if (isComment(around)) continue;
    const declaration = valueAt(m[1], at);
    if (declaration === undefined) undeclared.add(m[1]);
    if (m.index < wordEnd) continue;
    let start = m.index;
    let end = start + m[0].length;
    let replacement: string;
    if (around === "") {
      ({ start, end } = wordAround(text, m.index));
      wordEnd = end;
      const word = text.slice(start, end);
      const expand = (form: "value" | "quoted"): string =>
        (form === "quoted" ? withQuotesEscaped(word) : word).replaceAll(
          SUBSTITUTION,
          (raw, name: string) => {
            const known = valueAt(name, at);
            return known ? resolve(known)![form] : raw;
          },
        );
      const plain = expand("value");
      if (plain === word) continue;
      replacement = isOneToken(plain) ? plain : `"${expand("quoted")}"`;
    } else {
      if (declaration === undefined) continue;
      const { value, quoted } = resolve(declaration)!;
      // A text block loses this indentation again.
      replacement = around.startsWith('"""')
        ? value.replaceAll("\n", `\n${blockIndent(around)}`)
        : quoted;
    }
    inserted += replacement.length;
    if (inserted > MAX_SUBSTITUTED) break;
    replacements.push({ start, end, text: replacement });
  }
  replacements.sort((x, y) => x.start - y.start);
  return { ...rewrite(text, replacements), undeclared };
};

const hardRemovedToParseError = (
  e: HardRemovedError,
): ChevrotainParseError => ({
  message: `\`${e.construct}\` is no longer supported. ${e.hint}`,
  line: e.range.start.line,
  column: e.range.start.col,
});

const isInside = (
  err: { offset?: number },
  ranges: readonly SourceLocation[],
): boolean =>
  err.offset !== undefined &&
  ranges.some(
    (r) => err.offset! >= r.start.offset && err.offset! < r.end.offset,
  );
