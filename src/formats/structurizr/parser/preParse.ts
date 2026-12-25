/**
 * Post-lex / pre-parse passes for the Structurizr DSL chevrotain
 * parser. Two responsibilities:
 *
 *   1. **Opaque-block stripping.** Workspace-scope blocks the linter
 *      does not interpret (`views`, `styles`, `configuration`,
 *      `branding`, `terminology`, `themes`) are removed from the
 *      token stream by balance-brace counting. The parser only sees
 *      the parts of the workspace it can model; the stripped chunks
 *      are surfaced as `OpaqueBlock[]` so a future writer can put
 *      them back verbatim on round-trip.
 *
 *   2. **Hard-removed reference errors.** The official reference
 *      parser throws on `!ref`, `!extend`, `!constant`, and
 *      `enterprise`. The lexer emits dedicated tokens for them; this
 *      pass converts every occurrence into a `HardRemovedError` with
 *      a hint at the modern replacement and removes the offending
 *      tokens so the rest of the file still parses.
 *
 * Both passes operate on the already-lexed token array — they don't
 * re-read the source. Source location for opaque blocks is rebuilt
 * from the spanning `{`…`}` token range so callers can highlight the
 * block in the original file.
 */

import type { IToken } from "chevrotain";
import type { TokenType } from "chevrotain";
import { tokenMatcher } from "chevrotain";

import type { SourceLocation } from "../../../model";
import { tokenText } from "./strings";
import {
  ArchetypeRelationship,
  Archetypes,
  BangAdrs,
  BangComponents,
  BangConstantHardError,
  BangDecisions,
  BangDocs,
  BangElementSelector,
  BangElementsSelector,
  BangExtendHardError,
  BangInclude,
  BangPlugin,
  BangRefHardError,
  BangRelationshipSelector,
  BangRelationshipsSelector,
  BangScript,
  BareWord,
  Branding,
  Component,
  Configuration,
  Container,
  ContainerInstance,
  DeploymentEnvironment,
  DeploymentGroup,
  DeploymentNode,
  Description,
  DIRECTIVES,
  Element,
  EnterpriseHardError,
  Equals,
  Extends,
  Group,
  HealthCheck,
  Identifier,
  ImpliedRelationships,
  InfrastructureNode,
  InstanceOf,
  LBrace,
  Model,
  Name,
  NoRelationship,
  Person,
  Perspectives,
  Properties,
  RBrace,
  Relationship,
  SoftwareSystem,
  SoftwareSystemInstance,
  StringLiteral,
  StructurizrLexer,
  Styles,
  Tag,
  Tags,
  Technology,
  Terminology,
  TextBlock,
  Theme,
  Themes,
  This,
  Url,
  UrlLiteral,
  Value,
  Views,
  Word,
  Workspace,
} from "./tokens";

export interface OpaqueBlock {
  /** The keyword that opened the block — `views`, `styles`, etc. */
  readonly name: string;
  /** SourceLocation from the keyword to the matching `}` (inclusive
   *  half-open: end points one past the closing brace). */
  readonly range: SourceLocation;
}

export interface HardRemovedError {
  /** Identifier of the construct (`!ref`, `enterprise`, …). */
  readonly construct: string;
  /** Human hint at the modern replacement. */
  readonly hint: string;
  readonly range: SourceLocation;
}

/**
 * Archetype alias declaration extracted from an `archetypes { ... }`
 * block. The alias name (LHS of `=`) becomes a synthetic keyword
 * usable in element declaration position; defaults from the body
 * (description / technology / tags) are applied during toModel when
 * an element is declared via the alias.
 */
export interface ArchetypeAlias {
  /** The base element-kind token type (Container, Person, etc.). */
  readonly baseTokenType: TokenType;
  /** Defaults merged with the element declared via this alias. */
  readonly defaults: ArchetypeDefaults;
}

/** A kind keyword or an arrow with the defaults of its archetype. */
export interface ArchetypedToken extends IToken {
  readonly archetypeDefaults?: ArchetypeDefaults;
}

export interface ArchetypeDefaults {
  readonly description?: string;
  readonly technology?: string;
  readonly tags: readonly string[];
  /** Reference `ArchetypeParser` records `properties { … }` entries on
   *  the archetype and applies them to every element declared via the
   *  alias. Round-trip-compatible because aact stores them via
   *  `Element.properties` directly. */
  readonly properties: Readonly<Record<string, string>>;
  /** Reference applies archetype `perspectives { … }` to every
   *  declared element. Stored as `perspective.<name>` (description) +
   *  `perspective.<name>.value` (optional value) in `Element.properties`
   *  on the load side; same convention here. */
  readonly perspectives: Readonly<Record<string, string>>;
}

/**
 * A deployment-family block (`deploymentEnvironment`, `deploymentNode`,
 * …) that the linter parses-then-skips. Surfaced as info-level
 * diagnostics so users see what was ignored; the model itself does
 * not get a deployment view today.
 */
export interface ParsedInfoBlock {
  /** The keyword that opened the block. */
  readonly construct: string;
  /** Why this block was skipped. */
  readonly hint: string;
  readonly range: SourceLocation;
}

const OPAQUE_KEYWORDS = new Set<TokenType>([
  Views,
  Styles,
  Configuration,
  Branding,
  Terminology,
  Themes,
  Theme,
  // `archetypes { ... }` block — reference declares alias→base-kind
  // mappings with default positional values here. By the time the block
  // is stripped `extractAndApplyArchetypes` has read it.
  Archetypes,
  // Block-form `!directives`: each opens a `{ ... }` body that the
  // linter does not interpret. Reference grammar lets these appear at
  // workspace or model scope; positional args (script language name,
  // plugin id) sit between the keyword and `{`.
  BangScript,
  BangPlugin,
  BangComponents,
]);

/**
 * Deployment-family keywords. These ARE parsed by the reference DSL,
 * but the linter does not model deployment topology — we strip the
 * blocks and emit one info-issue per occurrence so users know what
 * was skipped.
 */
const DEPLOYMENT_KEYWORDS = new Set<TokenType>([
  DeploymentEnvironment,
  DeploymentNode,
  DeploymentGroup,
  InfrastructureNode,
  SoftwareSystemInstance,
  ContainerInstance,
  InstanceOf,
  HealthCheck,
]);

const DEPLOYMENT_HINT =
  "Deployment-family constructs are recognised but not modelled by aact yet. The block was skipped so the rest of the workspace still parses.";

const HARD_REMOVED = new Map<TokenType, { construct: string; hint: string }>([
  [
    BangRefHardError,
    {
      construct: "!ref",
      hint: "Removed in Structurizr DSL 1.0 — use `!element` or `!relationship` instead.",
    },
  ],
  [
    BangExtendHardError,
    {
      construct: "!extend",
      hint: "Removed in Structurizr DSL 1.0 — use `!element` or `!relationship` instead.",
    },
  ],
  [
    BangConstantHardError,
    {
      construct: "!constant",
      hint: "Renamed to `!const` in Structurizr DSL 1.0.",
    },
  ],
  [
    EnterpriseHardError,
    {
      construct: "enterprise",
      hint: "Removed in Structurizr DSL 1.0 — use a `group` element or model-level `properties` instead.",
    },
  ],
]);

const isOpaqueKeyword = (token: IToken): boolean =>
  OPAQUE_KEYWORDS.has(token.tokenType);

const isDeploymentKeyword = (token: IToken): boolean =>
  DEPLOYMENT_KEYWORDS.has(token.tokenType);

/**
 * Find the opening `{` of a block introduced by `tokens[keywordIdx]`.
 * Some block keywords accept positional arguments before the brace:
 *
 *   deploymentEnvironment "Production" {
 *   views "Some Name" {
 *
 * Skip ahead over strings and plain words. Returns the
 * index of the `{` token, or -1 if no opening brace is found before
 * any other significant token.
 */
const findOpeningBrace = (
  tokens: readonly IToken[],
  keywordIdx: number,
): number => {
  for (let k = keywordIdx + 1; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tokenMatcher(tk, LBrace)) return k;
    if (
      tokenMatcher(tk, StringLiteral) ||
      tokenMatcher(tk, Identifier) ||
      tokenMatcher(tk, Word)
    ) {
      continue;
    }
    return -1;
  }
  return -1;
};

/**
 * Index of the first `{` on the same (logical) line as
 * `tokens[keywordIdx]`, whatever sits in between — or -1. The
 * reference parser is line-based, so a block's header never spans
 * lines once `\`-continuations are joined. Used where the header
 * carries arbitrary arguments, as in deployment headers.
 */
const findOpeningBraceOnLine = (
  tokens: readonly IToken[],
  keywordIdx: number,
): number => {
  const line = tokens[keywordIdx].startLine;
  for (let k = keywordIdx + 1; k < tokens.length; k++) {
    const tk = tokens[k];
    if (tk.startLine !== line) return -1;
    if (tokenMatcher(tk, LBrace)) return k;
  }
  return -1;
};

/**
 * Last token of `!plugin <class>` or `!script <file>`, whose block of
 * parameters is optional. Its arguments end with the line, so the next
 * statement never lends it a block; a `{` alone on the next line opens one.
 */
const endOfRunnable = (tokens: readonly IToken[], start: number): number => {
  const line = tokens[start].startLine;
  let i = start + 1;
  while (
    i < tokens.length &&
    tokens[i].startLine === line &&
    tokenMatcher(tokens[i], Value)
  ) {
    i++;
  }
  if (tokens[i]?.tokenType !== LBrace) return i - 1;
  return tokens[start].tokenType === BangScript
    ? endOfScript(tokens, i)
    : findMatchingBrace(tokens, i, tokens.length);
};

/** The `}` of an inline script, whose code may say `x() // not a {`. */
const endOfScript = (tokens: readonly IToken[], openIdx: number): number => {
  let depth = 0;
  let commentLine: number | undefined;
  for (let i = openIdx; i < tokens.length; i++) {
    const { tokenType, image, startLine } = tokens[i];
    if (startLine === commentLine) continue;
    if (tokenType === LBrace) depth += 1;
    else if (tokenType === RBrace) depth -= 1;
    else if (/^(?:#|\/\/)/u.test(image)) commentLine = startLine;
    if (depth === 0) return i;
  }
  return -1;
};

const SELECTOR_KEYWORDS = new Set<TokenType>([
  BangElementSelector,
  BangElementsSelector,
  BangRelationshipSelector,
  BangRelationshipsSelector,
]);

/** Header text of a selector block, carried by its keyword token. */
export interface SelectorToken extends IToken {
  readonly expression?: string;
}

/**
 * Fold each selector header (`!elements element.type==Container {`) into
 * its keyword token: the expression has its own syntax, which the DSL
 * tokens do not cover. `headers` are the folded ranges — lexer errors
 * inside them are not errors.
 */
export const foldSelectorHeaders = (
  tokens: readonly IToken[],
  text: string,
  file: string,
): { tokens: IToken[]; headers: SourceLocation[] } => {
  const out: IToken[] = [];
  const headers: SourceLocation[] = [];
  let i = 0;
  while (i < tokens.length) {
    const keyword = tokens[i];
    i++;
    if (!SELECTOR_KEYWORDS.has(keyword.tokenType)) {
      out.push(keyword);
      continue;
    }
    while (
      i < tokens.length &&
      tokens[i].startLine === keyword.startLine &&
      !tokenMatcher(tokens[i], LBrace)
    ) {
      i++;
    }
    const last = tokens[i - 1];
    const from = keyword.startOffset + keyword.image.length;
    const brace = tokens[i];
    let to = text.indexOf("\n", from);
    if (brace?.startLine === keyword.startLine) to = brace.startOffset;
    else if (to === -1) to = text.length;
    const raw = text.slice(from, to).trim();
    const folded: SelectorToken = {
      ...keyword,
      endOffset: last.endOffset,
      endLine: last.endLine,
      endColumn: last.endColumn,
      expression: /^"[^"]*"$/u.test(raw) ? raw.slice(1, -1) : raw,
    };
    out.push(folded);
    headers.push({
      ...rangeOfTokens(keyword, last, file),
      end: { line: keyword.startLine!, col: 1, offset: to },
    });
  }
  return { tokens: out, headers };
};

const rangeOfTokens = (
  first: IToken,
  last: IToken,
  file: string,
): SourceLocation => ({
  file,
  start: {
    line: first.startLine!,
    col: first.startColumn!,
    offset: first.startOffset,
  },
  end: {
    line: last.endLine!,
    col: last.endColumn! + 1,
    offset: last.endOffset! + 1,
  },
});

/**
 * Walk the token array. When an opaque keyword is followed by `{`,
 * balance braces to find the closing `}` and drop every token in
 * between. Nested `{`…`}` pairs inside the opaque block are matched
 * by depth so a `views { container "X" { … } }` block strips cleanly.
 *
 * If the opening `{` is missing (e.g. `views { ... }` mis-lexed) or
 * the closing `}` is never found, the pass leaves the tokens alone
 * so chevrotain's own error recovery can surface a useful diagnostic.
 */
export const stripOpaqueBlocks = (
  tokens: readonly IToken[],
  file: string,
): { tokens: IToken[]; blocks: OpaqueBlock[] } => {
  const out: IToken[] = [];
  const blocks: OpaqueBlock[] = [];

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!isOpaqueKeyword(t)) {
      out.push(t);
      i++;
      continue;
    }
    let j: number;
    if (tokenMatcher(t, BangPlugin) || tokenMatcher(t, BangScript)) {
      j = endOfRunnable(tokens, i);
    } else {
      const brace = findOpeningBrace(tokens, i);
      j = brace < 0 ? -1 : findMatchingBrace(tokens, brace, tokens.length);
    }
    if (j < 0) {
      // No block, or an unbalanced one — fall back to passing tokens through so the parser
      // surfaces a real error rather than us silently swallowing the
      // tail of the file.
      out.push(t);
      i++;
      continue;
    }
    blocks.push({
      name: t.image,
      range: rangeOfTokens(t, tokens[j], file),
    });
    i = j + 1;
  }

  return { tokens: out, blocks };
};

// ── Archetype alias support ─────────────────────────────────────────────

/**
 * Token type for each base element kind an archetype can alias.
 * Lowercased keys for case-insensitive lookup (reference DSL dispatches
 * case-insensitively).
 */
const ARCHETYPE_BASE_KEYWORDS: ReadonlyMap<string, TokenType> = new Map([
  ["person", Person],
  ["softwaresystem", SoftwareSystem],
  ["container", Container],
  ["component", Component],
  ["group", Group],
  ["element", Element],
]);

interface ArchetypeBlock {
  readonly start: number;
  readonly brace: number;
  readonly end: number;
}

/** The `archetypes { … }` blocks: one per workspace, so more than one
 *  when a workspace extends another. */
const archetypeBlocks = (tokens: readonly IToken[]): ArchetypeBlock[] => {
  const blocks: ArchetypeBlock[] = [];
  for (const [start, token] of tokens.entries()) {
    if (!tokenMatcher(token, Archetypes)) continue;
    const brace = findOpeningBrace(tokens, start);
    if (brace < 0) continue;
    const end = findMatchingBrace(tokens, brace, tokens.length);
    if (end >= 0) blocks.push({ start, brace, end });
  }
  return blocks;
};

/**
 * Reads the `archetypes { ... }` blocks from the token stream,
 * extracts alias declarations of the form
 * `<aliasName> = <baseKeyword|otherAlias> [ { defaults? } ]`, and walks
 * the rest of the stream substituting each alias-as-kind usage with
 * the resolved base keyword token. Chained aliases are resolved
 * recursively (e.g. `springBoot = application { … }` where
 * `application = container { … }` becomes `springBoot → container`
 * with merged defaults).
 *
 * The substituted token carries the defaults to apply — the visitor
 * reads them when building the element AST node so toModel can merge
 * the defaults onto the resulting Container without altering Source
 * positions.
 *
 * Out of scope (deliberate):
 *   - `metadata` defaults and deployment-node archetypes.
 */
export const extractAndApplyArchetypes = (
  source: readonly IToken[],
): {
  tokens: IToken[];
  aliasMap: ReadonlyMap<string, ArchetypeAlias>;
} => {
  const aliasMap = new Map<string, ArchetypeAlias>();
  const relationshipMap = new Map<string, ArchetypeDefaults>();
  const { tokens, usages } = plainRelationshipArrows(source);

  const blocks = archetypeBlocks(tokens);
  if (blocks.length === 0) return { tokens: [...tokens], aliasMap };

  // Walk the block contents and extract every declaration. Two forms:
  //
  //   1. Alias decl: `<Identifier> Equals <baseKw|aliasIdent> [LBrace … RBrace]`
  //      → registered in `aliasMap` keyed by alias name (lowercased).
  //   2. Kind-default decl: `<baseKeyword> [LBrace … RBrace]`
  //      → registered in `kindDefaults` keyed by base-keyword name
  //      (lowercased) per `archetypes-for-defaults.dsl` fixture. Reference
  //      applies these defaults to every element of the matching kind.
  //
  // The two forms are distinguished by whether `Equals` follows the
  // first identifier-like token.
  const kindDefaults = new Map<string, ArchetypeDefaults>();
  for (const { brace, end } of blocks) {
    let i = brace + 1;
    while (i < end) {
      const advance = tryConsumeArchetypeDecl(
        tokens,
        i,
        end,
        aliasMap,
        kindDefaults,
        relationshipMap,
        usages,
      );
      i = advance ?? i + 1;
    }
  }

  // Token-stream substitution pass. The archetypes block stays in
  // place and will be stripped later by `stripOpaqueBlocks`. Two
  // mutations happen here:
  //   - Alias-as-kind usage (`<id> = <alias> "X"`): rewrite the alias
  //     `Identifier` token as the base-keyword token with the alias's
  //     defaults attached.
  //   - Kind-default usage (`<id> = <baseKeyword> "X"` matching a
  //     declared kind-default): attach the kind defaults to the
  //     existing keyword token so the visitor merges them onto the
  //     element. The token type doesn't change.
  const out: IToken[] = [];
  for (const [k, t] of tokens.entries()) {
    if (blocks.some((block) => k >= block.start && k <= block.end)) {
      out.push(t);
      continue;
    }
    if (t.tokenType.name === "Identifier") {
      const alias = aliasMap.get(t.image.toLowerCase());
      if (!alias) {
        out.push(t);
        continue;
      }
      if (!isKindPosition(t, out.at(-1), tokens[k + 1])) {
        out.push(t);
        continue;
      }
      out.push(withDefaults(retag(t, alias.baseTokenType), alias.defaults));
      continue;
    }
    if (tokenMatcher(t, Relationship)) {
      const defaults = relationshipMap.get(usages.get(t) ?? ARROW);
      out.push(defaults ? withDefaults(t, defaults) : t);
      continue;
    }
    // Kind-default propagation: any keyword token whose lowercased
    // name matches a kind-default decl in `archetypes { … }`.
    const kindKey = t.tokenType.name.toLowerCase();
    const kindDefault = kindDefaults.get(kindKey);
    if (kindDefault && isKindPosition(t, out.at(-1), tokens[k + 1])) {
      out.push(withDefaults(t, kindDefault));
      continue;
    }
    out.push(t);
  }
  return { tokens: out, aliasMap };
};

/**
 * Whether `token` stands where the kind of a declared element does:
 *   1. after `Equals` (`<id> = container "X"`)
 *   2. first on its line and followed by a name (`container "X"`), the
 *      form without an identifier.
 */
const isKindPosition = (
  token: IToken,
  prev: IToken | undefined,
  next: IToken | undefined,
): boolean => {
  if (!prev) return false;
  if (tokenMatcher(prev, Equals)) return true;
  const startsLine =
    tokenMatcher(prev, LBrace) || (prev.endLine ?? 0) < (token.startLine ?? 0);
  return startsLine && next !== undefined && tokenMatcher(next, Value);
};

/**
 * Try to consume one archetype declaration at `start`. Returns the
 * post-decl index when a declaration matched, or `undefined` to signal
 * "advance by 1". Two recognised forms:
 *   - Alias decl: `<Identifier> Equals <baseKw|aliasIdent> [LBrace … RBrace]`
 *   - Kind-default decl: `<baseKeyword> LBrace … RBrace`
 */
const tryConsumeArchetypeDecl = (
  tokens: readonly IToken[],
  start: number,
  blockEnd: number,
  aliasMap: Map<string, ArchetypeAlias>,
  kindDefaults: Map<string, ArchetypeDefaults>,
  relationshipMap: Map<string, ArchetypeDefaults>,
  usages: ReadonlyMap<IToken, string>,
): number | undefined => {
  const head = tokens[start];
  const headImage = head.image.toLowerCase();
  const relationship = consumeRelationshipDecl(
    tokens,
    start,
    blockEnd,
    relationshipMap,
    usages,
  );
  if (relationship !== undefined) return relationship;
  if (
    head.tokenType.name === "Identifier" &&
    start + 2 < blockEnd &&
    tokenMatcher(tokens[start + 1], Equals)
  ) {
    return consumeAliasDecl(tokens, start, blockEnd, aliasMap, kindDefaults);
  }
  if (
    ARCHETYPE_BASE_KEYWORDS.has(headImage) &&
    start + 1 < blockEnd &&
    tokenMatcher(tokens[start + 1], LBrace)
  ) {
    return consumeKindDefault(tokens, start, blockEnd, headImage, kindDefaults);
  }
  return undefined;
};

const ARROW = "->";

/**
 * Turn every `--https->` into the plain `->` the grammar knows, and
 * remember which archetype each one names. An archetype that is never
 * declared is a plain relationship, as in the reference parser.
 */
const plainRelationshipArrows = (
  source: readonly IToken[],
): { tokens: readonly IToken[]; usages: ReadonlyMap<IToken, string> } => {
  const usages = new Map<IToken, string>();
  const tokens = source.map((t) => {
    if (!tokenMatcher(t, ArchetypeRelationship)) return t;
    const plain = retag(t, Relationship);
    usages.set(plain, t.image.slice(2, -2).toLowerCase());
    return plain;
  });
  return { tokens, usages };
};

/**
 * `-> { … }` (defaults of every plain relationship), `https = -> { … }`
 * and the chained `https = --sync-> { … }`. Returns the index after the
 * declaration, or undefined when this is another kind of declaration.
 */
const consumeRelationshipDecl = (
  tokens: readonly IToken[],
  start: number,
  blockEnd: number,
  relationshipMap: Map<string, ArchetypeDefaults>,
  usages: ReadonlyMap<IToken, string>,
): number | undefined => {
  const named = start + 2 < blockEnd && tokenMatcher(tokens[start + 1], Equals);
  const arrowIdx = named ? start + 2 : start;
  const arrow = tokens[arrowIdx];
  if (!tokenMatcher(arrow, Relationship)) return undefined;
  const parent = relationshipMap.get(usages.get(arrow) ?? ARROW);
  let next = arrowIdx + 1;
  let defaults = inheritedDefaults(named ? parent : undefined);
  if (next < blockEnd && tokenMatcher(tokens[next], LBrace)) {
    const bodyEnd = findMatchingBrace(tokens, next, blockEnd);
    if (bodyEnd < 0) return next + 1;
    defaults = mergeArchetypeDefaults(
      defaults,
      parseArchetypeBody(tokens, next + 1, bodyEnd),
    );
    next = bodyEnd + 1;
  }
  const name = named ? tokens[start].image.toLowerCase() : ARROW;
  relationshipMap.set(name, defaults);
  return next;
};

/** What an archetype takes from the one it extends: description,
 *  technology and tags — not properties or perspectives (reference
 *  `StructurizrDslParser.extendArchetype`). */
const inheritedDefaults = (
  parent: ArchetypeDefaults | undefined,
): ArchetypeDefaults => ({
  ...EMPTY_DEFAULTS,
  description: parent?.description,
  technology: parent?.technology,
  tags: parent?.tags ?? [],
});

const consumeAliasDecl = (
  tokens: readonly IToken[],
  start: number,
  blockEnd: number,
  aliasMap: Map<string, ArchetypeAlias>,
  kindDefaults: ReadonlyMap<string, ArchetypeDefaults>,
): number | undefined => {
  const aliasName = tokens[start].image;
  const rhsImage = tokens[start + 2].image.toLowerCase();
  const baseTokenType = resolveBaseType(rhsImage, aliasMap);
  if (!baseTokenType) {
    // Unrecognised RHS — a kind we don't model. Skip past the `<id> = <rhs>` triple.
    return start + 3;
  }
  let next = start + 3;
  let defaults = inheritedDefaults(
    aliasMap.get(rhsImage)?.defaults ?? kindDefaults.get(rhsImage),
  );
  if (next < blockEnd && tokenMatcher(tokens[next], LBrace)) {
    const bodyEnd = findMatchingBrace(tokens, next, blockEnd);
    if (bodyEnd > next) {
      defaults = mergeArchetypeDefaults(
        defaults,
        parseArchetypeBody(tokens, next + 1, bodyEnd),
      );
      next = bodyEnd + 1;
    } else {
      next++;
    }
  }
  aliasMap.set(aliasName.toLowerCase(), { baseTokenType, defaults });
  return next;
};

const consumeKindDefault = (
  tokens: readonly IToken[],
  start: number,
  blockEnd: number,
  headImage: string,
  kindDefaults: Map<string, ArchetypeDefaults>,
): number | undefined => {
  const bodyEnd = findMatchingBrace(tokens, start + 1, blockEnd);
  if (bodyEnd <= start + 1) return undefined;
  const defaults = parseArchetypeBody(tokens, start + 2, bodyEnd);
  const existing = kindDefaults.get(headImage) ?? EMPTY_DEFAULTS;
  kindDefaults.set(headImage, mergeArchetypeDefaults(existing, defaults));
  return bodyEnd + 1;
};

/**
 * Resolve the RHS of an archetype declaration to a base token type.
 * The RHS is either a direct base keyword (`container`, `person`, …)
 * or another alias previously declared in the same block.
 */
const resolveBaseType = (
  rhsImageLower: string,
  aliasMap: ReadonlyMap<string, ArchetypeAlias>,
): TokenType | undefined => {
  return (
    ARCHETYPE_BASE_KEYWORDS.get(rhsImageLower) ??
    aliasMap.get(rhsImageLower)?.baseTokenType
  );
};

const findMatchingBrace = (
  tokens: readonly IToken[],
  openIdx: number,
  hardLimit: number,
): number => {
  let depth = 1;
  let j = openIdx + 1;
  while (j < hardLimit && depth > 0) {
    if (tokenMatcher(tokens[j], LBrace)) depth++;
    else if (tokenMatcher(tokens[j], RBrace)) depth--;
    if (depth === 0) return j;
    j++;
  }
  return -1;
};

/**
 * Parse the body of one archetype declaration (`{ description "…"; tag
 * "…"; technology "…"; properties { … }; perspectives { … } }`) and
 * extract supported defaults. Mirrors `ArchetypeParser.java` plus
 * `Archetype.addProperties` / `addPerspectives` from the reference.
 */
const parseArchetypeBody = (
  tokens: readonly IToken[],
  start: number,
  end: number,
): ArchetypeDefaults => {
  let description: string | undefined;
  let technology: string | undefined;
  const tags: string[] = [];
  const properties: Record<string, string> = {};
  const perspectives: Record<string, string> = {};
  let i = start;
  while (i < end) {
    const stepResult = stepArchetypeBody(tokens, i, end, {
      onDescription: (v) => {
        description = v;
      },
      onTechnology: (v) => {
        technology = v;
      },
      onTags: (vals) => tags.push(...vals),
      properties,
      perspectives,
    });
    i = stepResult ?? i + 1;
  }
  return { description, technology, tags, properties, perspectives };
};

interface ArchetypeBodyCallbacks {
  onDescription: (v: string) => void;
  onTechnology: (v: string) => void;
  onTags: (vals: readonly string[]) => void;
  properties: Record<string, string>;
  perspectives: Record<string, string>;
}

/**
 * Consume one body statement from an archetype body. Returns the
 * post-statement index or `undefined` to advance by 1.
 */
const stepArchetypeBody = (
  tokens: readonly IToken[],
  i: number,
  end: number,
  cb: ArchetypeBodyCallbacks,
): number | undefined => {
  const t = tokens[i];
  const value = i + 1 < end ? valueText(tokens[i + 1], t) : undefined;
  if (tokenMatcher(t, Description) && value !== undefined) {
    cb.onDescription(value);
    return i + 2;
  }
  if (tokenMatcher(t, Technology) && value !== undefined) {
    cb.onTechnology(value);
    return i + 2;
  }
  if (tokenMatcher(t, Tag) || tokenMatcher(t, Tags)) {
    return consumeTagsArgs(tokens, i + 1, end, cb.onTags);
  }
  if (
    tokenMatcher(t, Properties) &&
    i + 1 < end &&
    tokenMatcher(tokens[i + 1], LBrace)
  ) {
    const close = findMatchingBrace(tokens, i + 1, end);
    if (close > i + 1) {
      parsePropertiesIntoMap(tokens, i + 2, close, cb.properties);
      return close + 1;
    }
  }
  if (
    tokenMatcher(t, Perspectives) &&
    i + 1 < end &&
    tokenMatcher(tokens[i + 1], LBrace)
  ) {
    const close = findMatchingBrace(tokens, i + 1, end);
    if (close > i + 1) {
      parsePerspectivesIntoMap(tokens, i + 2, close, cb.perspectives);
      return close + 1;
    }
  }
  // Unrecognised LBrace — skip past the balanced block.
  if (tokenMatcher(t, LBrace)) {
    const close = findMatchingBrace(tokens, i, end);
    return close > i ? close + 1 : undefined;
  }
  return undefined;
};

/** Text of an argument of the statement `head` is in. A quoted string is
 *  one wherever it is, as in the grammar; anything else on its line only. */
const valueText = (token: IToken, head: IToken): string | undefined =>
  tokenMatcher(token, StringLiteral) ||
  (tokenMatcher(token, Value) && token.startLine === head.startLine)
    ? tokenText(token)
    : undefined;

/**
 * Consume the values after `tag` / `tags`.
 * Each value may be a CSV list (`tags "a,b,c"` and `tags "a" "b" "c"`
 * are both valid per the reference).
 */
const consumeTagsArgs = (
  tokens: readonly IToken[],
  start: number,
  end: number,
  onTags: (vals: readonly string[]) => void,
): number => {
  let j = start;
  const collected: string[] = [];
  for (; j < end; j++) {
    const raw = valueText(tokens[j], tokens[start - 1]);
    if (raw === undefined) break;
    for (const piece of raw.split(",")) {
      const trimmed = piece.trim();
      if (trimmed) collected.push(trimmed);
    }
  }
  onTags(collected);
  return j;
};

/**
 * Parse `<key> <value>` pairs inside `properties { … }`. Key + value
 * may each be quoted or a bare word.
 */
const parsePropertiesIntoMap = (
  tokens: readonly IToken[],
  start: number,
  end: number,
  out: Record<string, string>,
): void => {
  let i = start;
  while (i + 1 < end) {
    const keyTok = tokens[i];
    const value = valueText(tokens[i + 1], keyTok);
    if (!tokenMatcher(keyTok, Value) || value === undefined) {
      i++;
      continue;
    }
    out[tokenText(keyTok)] = value;
    i += 2;
  }
};

/**
 * Parse `<name> <description> [value]` per-line inside `perspectives {
 * … }`. Mirrors the load-side convention from
 * `json.ts:toProperties` — stored as `perspective.<name>` (the
 * description) plus `perspective.<name>.value` when the optional
 * value slot was supplied.
 */
const parsePerspectivesIntoMap = (
  tokens: readonly IToken[],
  start: number,
  end: number,
  out: Record<string, string>,
): void => {
  let i = start;
  while (i + 1 < end) {
    const nameTok = tokens[i];
    if (!tokenMatcher(nameTok, Value)) {
      i++;
      continue;
    }
    if (
      nameTok.tokenType.name === "Identifier" &&
      nameTok.image.toLowerCase() === "perspective" &&
      tokens[i + 2]?.tokenType.name === "LBrace"
    ) {
      i = parsePerspectiveBlockIntoMap(tokens, i + 1, end, out);
      continue;
    }
    const description = valueText(tokens[i + 1], nameTok);
    if (description === undefined) {
      i++;
      continue;
    }
    const name = tokenText(nameTok);
    out[`perspective.${name}`] = description;
    // One entry per line.
    const valTok = i + 2 < end ? tokens[i + 2] : undefined;
    if (
      valTok &&
      tokenMatcher(valTok, Value) &&
      valTok.startLine === nameTok.startLine
    ) {
      out[`perspective.${name}.value`] = tokenText(valTok);
      i += 3;
    } else {
      i += 2;
    }
  }
};

/**
 * Block form `perspective <name> { description "…" value "…" url "…" }`
 * (DSL 6.1), starting at the name token. Returns the index after the
 * closing brace.
 */
const parsePerspectiveBlockIntoMap = (
  tokens: readonly IToken[],
  nameIndex: number,
  end: number,
  out: Record<string, string>,
): number => {
  const name = tokenText(tokens[nameIndex]);
  const fields: Record<string, string> = {};
  let i = nameIndex + 2;
  while (i < end && tokens[i].tokenType.name !== "RBrace") {
    const value = tokens[i + 1] as IToken | undefined;
    if (value && i + 1 < end && value.tokenType.name !== "RBrace") {
      fields[tokens[i].image.toLowerCase()] = tokenText(value);
      i += 2;
    } else {
      i++;
    }
  }
  out[`perspective.${name}`] = fields.description ?? "";
  out[`perspective.${name}.value`] = fields.value ?? "";
  if ("url" in fields) out[`perspective.${name}.url`] = fields.url;
  return i + 1;
};

const mergeArchetypeDefaults = (
  base: ArchetypeDefaults,
  add: ArchetypeDefaults,
): ArchetypeDefaults => ({
  description: add.description ?? base.description,
  technology: add.technology ?? base.technology,
  tags: [...base.tags, ...add.tags],
  properties: { ...base.properties, ...add.properties },
  perspectives: { ...base.perspectives, ...add.perspectives },
});

const EMPTY_DEFAULTS: ArchetypeDefaults = {
  tags: [],
  properties: {},
  perspectives: {},
};

/** Attaches the archetype defaults the visitor puts on the AST node. */
const withDefaults = (
  token: IToken,
  defaults: ArchetypeDefaults,
): ArchetypedToken => ({ ...token, archetypeDefaults: defaults });

/**
 * Inline directive keywords that take 1–2 positional args and NO body:
 * `!docs <path> [importer]`, `!decisions <path> [importer]`,
 * `!adrs <path> [importer]`. The linter ignores them entirely — but
 * we must strip the keyword AND its arguments, otherwise the parser
 * sees orphan identifiers/strings after the directive and reports
 * grammar errors. The pass walks the token stream; when it spots an
 * inline-directive keyword, it skips ahead over up to two trailing
 * values.
 */
const INLINE_DIRECTIVES = [BangDocs, BangDecisions, BangAdrs];

const isInlineDirective = (token: IToken): boolean =>
  INLINE_DIRECTIVES.some((k) => tokenMatcher(token, k));

const isInlineDirectiveArg = (token: IToken): boolean =>
  tokenMatcher(token, Value);

/** Every keyword by its lower-case spelling. */
const KEYWORDS: ReadonlyMap<string, TokenType> = new Map(
  [
    Workspace,
    Model,
    Archetypes,
    Person,
    SoftwareSystem,
    Container,
    Component,
    Group,
    Element,
    Name,
    Description,
    Technology,
    Tags,
    Tag,
    Url,
    Properties,
    Perspectives,
    DeploymentEnvironment,
    DeploymentNode,
    DeploymentGroup,
    InfrastructureNode,
    SoftwareSystemInstance,
    ContainerInstance,
    InstanceOf,
    HealthCheck,
    Views,
    Styles,
    Configuration,
    Branding,
    Terminology,
    Themes,
    Theme,
    EnterpriseHardError,
    ImpliedRelationships,
  ].map((type) => [
    type === EnterpriseHardError ? "enterprise" : type.name.toLowerCase(),
    type,
  ]),
);

/** Keywords of what `id =` can declare. */
const ASSIGNABLE = new Set<TokenType>([
  Person,
  SoftwareSystem,
  Container,
  Component,
  Group,
  Element,
  ...DEPLOYMENT_KEYWORDS,
]);

/** These are read as keywords wherever they stand. */
const ANYWHERE = new Set<TokenType>([
  Person,
  SoftwareSystem,
  Container,
  Component,
  Group,
]);

/** Statements that never open a block: `Name {` reopens an element. */
const WITHOUT_BLOCK = new Set<TokenType>([
  Name,
  Description,
  Technology,
  Tags,
  Tag,
  Url,
  ImpliedRelationships,
]);

/** Whether `token` begins a statement, given the token in front of it. */
const startsStatement = (token: IToken, prev: IToken | undefined): boolean =>
  prev === undefined ||
  prev.tokenType === LBrace ||
  prev.tokenType === RBrace ||
  (prev.endLine ?? 0) < (token.startLine ?? 0);

/**
 * The keyword a word in another case stands for. The reference compares
 * keywords ignoring case, but only the first word of a statement (after
 * `id =`), so `softwareSystem NAME` and `NAME = …` stay what they are.
 */
const keywordFor = (
  tokens: readonly IToken[],
  i: number,
  prev: IToken | undefined,
): TokenType | undefined => {
  const token = tokens[i];
  const word = token.image.toLowerCase();
  if (word === "this") {
    return isArrow(prev) || isArrow(tokens.at(i + 1)) ? This : undefined;
  }
  if (word === "extends") {
    return prev?.tokenType === Workspace ? Extends : undefined;
  }
  const keyword = KEYWORDS.get(word);
  if (keyword === undefined || ANYWHERE.has(keyword)) return keyword;
  if (prev?.tokenType === Equals) {
    return ASSIGNABLE.has(keyword) ? keyword : undefined;
  }
  if (!startsStatement(token, prev)) return undefined;
  return WITHOUT_BLOCK.has(keyword) && tokens[i + 1]?.tokenType === LBrace
    ? undefined
    : keyword;
};

/** `model = container "Model"`, `model -> views`: next to `=` or an arrow
 *  a keyword is an identifier. `this` keeps its meaning. */
const isNameSlot = (tokens: readonly IToken[], i: number): boolean => {
  const { tokenType, image } = tokens[i];
  if (
    !/^\w/u.test(image) ||
    image.toLowerCase() === "this" ||
    !tokenType.CATEGORIES?.includes(BareWord)
  )
    return false;
  const next = tokens.at(i + 1);
  return (
    next?.tokenType === Equals ||
    isArrow(next) ||
    (i > 0 && isArrow(tokens[i - 1]))
  );
};

const isArrow = (token: IToken | undefined): boolean =>
  token?.tokenType === Relationship ||
  token?.tokenType === ArchetypeRelationship;

/**
 * Follows the braces of a token stream and tells, for each token in turn,
 * how many words a line has at most in the `properties` or `perspectives`
 * block it stands in; 0 outside of one. Every word there is a plain key or
 * value.
 */
const pairBlocks = (): ((
  token: IToken,
  prev: IToken | undefined,
  beforePrev: IToken | undefined,
) => number) => {
  const blocks: number[] = [];
  return (token, prev, beforePrev) => {
    const most = blocks.at(-1) ?? 0;
    if (token.tokenType === LBrace) {
      const opener =
        prev !== undefined && startsStatement(prev, beforePrev)
          ? prev.image.toLowerCase()
          : "";
      if (most > 0 || opener === "properties") blocks.push(2);
      else blocks.push(opener === "perspectives" ? 3 : 0);
    } else if (token.tokenType === RBrace) blocks.pop();
    return most;
  };
};

/** Keywords with a value right behind them: `description ->z` and
 *  `container =x` are neither a relationship nor an assignment. */
const TAKES_VALUE = new Set<TokenType>([
  Workspace,
  Person,
  SoftwareSystem,
  Container,
  Component,
  Group,
  Element,
  Name,
  Description,
  Technology,
  Tags,
  Tag,
  Url,
]);

const takesValue = ({ image }: IToken): boolean => {
  const keyword = KEYWORDS.get(image.toLowerCase());
  return keyword !== undefined && TAKES_VALUE.has(keyword);
};

/**
 * `id=person "X"` and `id =person "X"`: the reference wants spaces around
 * the `=`, aact also reads it without them.
 */
const splitAssignments = (tokens: readonly IToken[]): readonly IToken[] => {
  if (!tokens.some((t) => t.tokenType === Word && t.image.includes("="))) {
    return tokens;
  }
  const inPairs = pairBlocks();
  return tokens.flatMap((token, i): readonly IToken[] => {
    const prev = tokens.at(i - 1);
    const first = i > 0 ? prev : undefined;
    const second = i > 1 ? tokens[i - 2] : undefined;
    if (inPairs(token, first, second) > 0 || token.tokenType !== Word)
      return [token];
    const parts = /^([\w.-]*)(=)(.*)$/su.exec(token.image);
    if (!parts) return [token];
    const isWhole = parts[1] !== "" && startsStatement(token, first);
    const isRest =
      parts[1] === "" &&
      first !== undefined &&
      startsStatement(first, second) &&
      !takesValue(first);
    if (!isWhole && !isRest) return [token];
    let at = 0;
    return parts.slice(1).flatMap((part) => {
      const shift = at;
      at += part.length;
      return StructurizrLexer.tokenize(part).tokens.map((t) => ({
        ...t,
        startOffset: token.startOffset + shift + t.startOffset,
        endOffset: token.startOffset + shift + t.endOffset!,
        startLine: token.startLine,
        endLine: token.endLine,
        startColumn: token.startColumn! + shift + t.startOffset,
        endColumn: token.startColumn! + shift + t.endOffset!,
      }));
    });
  });
};

/** `web -> "db"` is `web -> db`, and so is `"web" -> db` on its own line. */
const isQuotedEnd = (tokens: readonly IToken[], i: number): boolean => {
  const { tokenType, image, startLine } = tokens[i];
  if (tokenType !== StringLiteral || !/^"[\w.-]+"$/u.test(image)) return false;
  const before = tokens.at(i - 1);
  if (i > 0 && isArrow(before)) return true;
  return isArrow(tokens[i + 1]) && (i === 0 || before?.startLine !== startLine);
};

const OPERATORS = new Set<TokenType>([
  Equals,
  Relationship,
  NoRelationship,
  ArchetypeRelationship,
]);

const isGlued = (token: IToken, next: IToken | undefined): boolean =>
  next !== undefined && token.endOffset! + 1 === next.startOffset;

/** Whether the statement `token` is in goes on with `next`. */
const continuesLine = (token: IToken, next: IToken | undefined): boolean =>
  next !== undefined &&
  next.tokenType !== RBrace &&
  !startsStatement(next, token);

/**
 * `=` and arrows are operators only as the first or second word of a
 * statement (after `id =`); anywhere else they are words: `softwareSystem
 * "A" =`, `tags ->z`. One written against a word is one word with it.
 */
const plainOperators = (tokens: readonly IToken[]): readonly IToken[] => {
  if (!tokens.some((t) => OPERATORS.has(t.tokenType))) return tokens;
  const inPairs = pairBlocks();
  const out: IToken[] = [];
  let index = 0;
  let isAssigned = false;
  let head: IToken | undefined;
  let last = -1;
  for (const [i, token] of tokens.entries()) {
    // Part of the word before it.
    if (i <= last) continue;
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const isPair = inPairs(token, prev, i > 1 ? tokens[i - 2] : undefined) > 0;
    if (startsStatement(token, prev)) {
      index = 0;
      isAssigned = false;
      head = token;
    }
    const at = index;
    index += 1;
    if (!OPERATORS.has(token.tokenType)) {
      out.push(token);
      continue;
    }
    const next = tokens.at(i + 1);
    if (isPair) {
      // A lone operator is left to `asPairWord`, which reports a third word.
      if (!isGlued(token, next)) {
        out.push(token);
        continue;
      }
    } else if (token.tokenType === Equals) {
      if (at === 1 && !isAssigned && continuesLine(token, next)) {
        out.push(token);
        isAssigned = true;
        index = 0;
        head = next;
        continue;
      }
    } else if (
      at === 0 ||
      (at === 1 &&
        continuesLine(token, next) &&
        ((token.tokenType === Relationship && !isGlued(token, next)) ||
          !takesValue(head!)))
    ) {
      out.push(token);
      continue;
    }
    last = i;
    while (
      isGlued(tokens[last], tokens[last + 1]) &&
      (OPERATORS.has(tokens[last + 1].tokenType) ||
        tokenMatcher(tokens[last + 1], BareWord))
    ) {
      last += 1;
    }
    out.push(joined(tokens.slice(i, last + 1)));
  }
  return out;
};

const joined = (tokens: readonly IToken[]): IToken => {
  const last = tokens.at(-1)!;
  return {
    ...retag(tokens[0], Word),
    image: tokens.map((t) => t.image).join(""),
    endOffset: last.endOffset,
    endLine: last.endLine,
    endColumn: last.endColumn,
  };
};

/** Give every word the token type it has where it stands. */
export const normalizeKeywordCase = (source: readonly IToken[]): IToken[] => {
  const tokens = plainOperators(splitAssignments(source));
  const inPairs = pairBlocks();
  const out: IToken[] = [];
  for (const [i, token] of tokens.entries()) {
    const prev = out.at(-1);
    const most = inPairs(token, prev, out.at(-2));
    out.push(
      most > 0 ? asPairWord(tokens, i, most) : normalized(tokens, i, prev),
    );
  }
  return out;
};

/**
 * What a pass below cuts out of the token stream or rejects. The reference
 * looks at the first word of a statement only, so a tag `enterprise`, a
 * technology `configuration` or a description `!docs` is a plain word.
 */
const STATEMENT_ONLY = new Set<TokenType>([
  ...OPAQUE_KEYWORDS,
  ...DEPLOYMENT_KEYWORDS,
  ...DIRECTIVES,
  EnterpriseHardError,
]);

const normalized = (
  tokens: readonly IToken[],
  i: number,
  prev: IToken | undefined,
): IToken => {
  const token = tokens[i];
  if (isQuotedEnd(tokens, i))
    return { ...retag(token, Identifier), image: token.image.slice(1, -1) };
  if (isNameSlot(tokens, i))
    return token.tokenType === Identifier ? token : retag(token, Identifier);
  if (
    STATEMENT_ONLY.has(token.tokenType) &&
    prev?.tokenType !== Equals &&
    !startsStatement(token, prev)
  )
    return retag(token, Word);
  if (token.tokenType !== Identifier) return token;
  const keyword = keywordFor(tokens, i, prev);
  return keyword ? retag(token, keyword) : token;
};

const PLAIN_WORDS = new Set<TokenType>([
  StringLiteral,
  TextBlock,
  UrlLiteral,
  Identifier,
  Word,
  LBrace,
  RBrace,
]);

/** Read before the entries of a block, in the reference as well. */
const READ_FIRST = new Set<TokenType>([BangInclude, BangPlugin, BangScript]);

/** A keyword in `properties { … }` is a word like any other, and so is an
 *  operator as the key or the value: `separator ->`. */
const asPairWord = (
  tokens: readonly IToken[],
  i: number,
  most: number,
): IToken => {
  const token = tokens[i];
  if (PLAIN_WORDS.has(token.tokenType)) return token;
  const isFirst = startsStatement(token, i > 0 ? tokens[i - 1] : undefined);
  if (isFirst && READ_FIRST.has(token.tokenType)) return token;
  if (!OPERATORS.has(token.tokenType)) return retag(token, Word);
  // A line with a word too many is an error, so it keeps its operator.
  let first = i;
  while (first > 0 && !startsStatement(tokens[first], tokens[first - 1]))
    first -= 1;
  let last = i;
  while (continuesLine(tokens[last], tokens.at(last + 1))) last += 1;
  const words = last - first + 1;
  const isAssignment =
    token.tokenType === Equals && i === first + 1 && words > 2;
  return words >= 2 && words <= most && !isAssignment
    ? retag(token, Word)
    : token;
};

/**
 * Chevrotain matches tokens via the numeric `tokenTypeIdx` for speed, so
 * BOTH that and the `tokenType` reference are set. A copy, so the original
 * lexer array isn't disturbed.
 */
const retag = (token: IToken, tokenType: TokenType): IToken => ({
  ...token,
  tokenType,
  tokenTypeIdx: tokenType.tokenTypeIdx!,
});

export const stripInlineDirectives = (tokens: readonly IToken[]): IToken[] => {
  const out: IToken[] = [];
  let i = 0;
  while (i < tokens.length) {
    const keywordTok = tokens[i];
    if (!isInlineDirective(keywordTok)) {
      out.push(keywordTok);
      i++;
      continue;
    }
    // Skip the keyword. Then skip up to two positional args, but only
    // if they sit on the SAME source line as the keyword — newlines
    // are stripped from the token stream, so we cross-check
    // `startLine` to avoid eating the next statement.
    const keywordLine = keywordTok.startLine;
    i++;
    let consumedArgs = 0;
    while (
      consumedArgs < 2 &&
      i < tokens.length &&
      isInlineDirectiveArg(tokens[i]) &&
      tokens[i].startLine === keywordLine
    ) {
      i++;
      consumedArgs++;
    }
  }
  return out;
};

/**
 * Walk the token array. When a deployment-family keyword is followed
 * by `{`, balance braces and strip the block — the linter does not
 * model deployment topology, so leaving the tokens in the stream
 * only creates parser noise. One `ParsedInfoBlock` is emitted per
 * stripped occurrence so callers can show "we saw N deployment
 * blocks and skipped them" instead of dropping them silently.
 *
 * A bare keyword without `{` (e.g. `instanceOf X` reference) is
 * passed through to the parser, which will surface a real error
 * since the grammar doesn't accept it at model scope. That's
 * preferred over silent loss.
 */
export const stripDeploymentBlocks = (
  tokens: readonly IToken[],
  file: string,
): { tokens: IToken[]; blocks: ParsedInfoBlock[] } => {
  const out: IToken[] = [];
  const blocks: ParsedInfoBlock[] = [];

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (!isDeploymentKeyword(t)) {
      out.push(t);
      i++;
      continue;
    }
    const braceIdx = findOpeningBraceOnLine(tokens, i);
    let j: number;
    if (braceIdx < 0) {
      // Body-less statement (`de = deploymentEnvironment "Live"`,
      // `containerInstance api`): the construct ends with its line,
      // or at a `}` closing the enclosing block on that line.
      j = i;
      while (
        j + 1 < tokens.length &&
        tokens[j + 1].startLine === t.startLine &&
        !tokenMatcher(tokens[j + 1], RBrace)
      ) {
        j++;
      }
    } else {
      j = findMatchingBrace(tokens, braceIdx, tokens.length);
      if (j < 0) {
        out.push(t);
        i++;
        continue;
      }
    }
    // If the deployment keyword is on the RHS of an assignment
    // (`live = deploymentEnvironment "X" { ... }`), the `live =`
    // tokens are already in `out`. Pop them so the orphan assignment
    // doesn't trip the parser.
    const last = out.at(-1);
    const beforeLast = out.at(-2);
    if (
      last &&
      beforeLast &&
      tokenMatcher(last, Equals) &&
      tokenMatcher(beforeLast, Identifier)
    ) {
      out.pop(); // Equals
      out.pop(); // Identifier
    }
    blocks.push({
      construct: t.image,
      hint: DEPLOYMENT_HINT,
      range: rangeOfTokens(t, tokens[j], file),
    });
    i = j + 1;
  }

  return { tokens: out, blocks };
};

/**
 * Walk the token array. Every match of a hard-removed token becomes
 * a `HardRemovedError` with file/line context; the token itself is
 * dropped from the stream so the rest of the file still parses.
 *
 * The token always points at a single lexeme (`!ref`, `enterprise`,
 * etc.), so the source range is just that token's start/end.
 */
export const findHardRemovedTokens = (
  tokens: readonly IToken[],
  file: string,
): { tokens: IToken[]; errors: HardRemovedError[] } => {
  const out: IToken[] = [];
  const errors: HardRemovedError[] = [];

  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    const meta = HARD_REMOVED.get(t.tokenType);
    if (!meta) {
      out.push(t);
      i++;
      continue;
    }
    // Hard-removed token. Emit the diagnostic. If a balanced
    // `{ ... }` block follows the keyword (possibly after positional
    // string/identifier args, e.g. `enterprise "Acme" { ... }` or
    // `!ref bank { ... }`), strip the whole block — otherwise its
    // body tokens flood the parser with junk errors. A bare token
    // (no body) just drops itself.
    errors.push({
      construct: meta.construct,
      hint: meta.hint,
      range: rangeOfTokens(t, t, file),
    });
    const braceIdx = findOpeningBrace(tokens, i);
    if (braceIdx < 0) {
      i++;
      continue;
    }
    const j = findMatchingBrace(tokens, braceIdx, tokens.length);
    if (j < 0) {
      // Unbalanced — leave the rest of the stream alone so the parser
      // produces a normal "missing }" error.
      i++;
      continue;
    }
    i = j + 1;
  }

  return { tokens: out, errors };
};
