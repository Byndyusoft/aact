/**
 * Structurizr DSL lexical tokens — chevrotain `createToken` definitions.
 *
 * Grounded in `.parser-refs/java/structurizr-dsl/src/main/java/com/structurizr/dsl/StructurizrDslTokens.java`
 * (token strings) and `StructurizrDslParser.java:30-49` (lexical patterns).
 *
 * Token ordering matters in chevrotain — longer/more-specific patterns
 * must come BEFORE shorter/more-general ones. A token that is a word has to
 * reach the end of the word (`END`), so `personnel` is not the `person`
 * keyword and `C#` is not an identifier with a comment behind it.
 */

import { createToken, Lexer } from "chevrotain";

import { skipGrammarValidations } from "../../_shared/grammarValidation";
import type { Comment } from "./comments";
import { commentAt } from "./comments";

// ── Whitespace and comments ────────────────────────────────────────────

/** Skipped. Also swallows a UTF-8 byte-order mark (`U+FEFF`), which
 * the loader leaves in the text so offsets stay aligned with the file
 * on disk — at the start of the entry file or of any `!include`d one. */
export const WhiteSpace = createToken({
  name: "WhiteSpace",
  pattern: /[ \t\uFEFF]+/,
  group: Lexer.SKIPPED,
});

/** `\r?\n` — physical newline. Logical-line joining via `\` continuation
 * is a pre-lex pass; by the time the lexer sees the source, lines are
 * already concatenated where needed. */
export const Newline = createToken({
  name: "Newline",
  pattern: /\r?\n/,
  group: Lexer.SKIPPED,
});

/** Matches a comment of one `kind`; elsewhere `#` and `//` are words. */
const comment =
  (kind: Comment["kind"]) =>
  (text: string, offset: number): RegExpExecArray | null => {
    if (text.startsWith("/*", offset) === (kind === "line")) return null;
    const found = commentAt(text, offset);
    return found?.kind === kind
      ? ([text.slice(offset, found.end)] as unknown as RegExpExecArray)
      : null;
  };

export const LineComment = createToken({
  name: "LineComment",
  pattern: comment("line"),
  start_chars_hint: ["#", "/"],
  line_breaks: false,
  group: Lexer.SKIPPED,
});

export const BlockComment = createToken({
  name: "BlockComment",
  pattern: comment("block"),
  start_chars_hint: ["/"],
  line_breaks: true,
  group: Lexer.SKIPPED,
});

/**
 * An opening `/*` that is never closed. Matches to the end of the
 * input, so the lexer gives up once instead of re-scanning the rest of
 * the file from every later `/*` (quadratic on a large file). The
 * parser never expects it: `parseSource` turns it into an
 * "unterminated block comment" error.
 */
export const UnterminatedBlockComment = createToken({
  name: "UnterminatedBlockComment",
  pattern: comment("unterminated"),
  start_chars_hint: ["/"],
  line_breaks: true,
});

// ── Words ──────────────────────────────────────────────────────────────

/**
 * What an unquoted word is made of. The reference tokenizer ends a word at
 * whitespace only; here a quote and a brace end it too, so `model{` and
 * `"X"}` still read as they always have. A `{…}` closed within the word
 * belongs to it: `/orders/{id}`, `${NAME}`.
 */
export const WORD_PART = String.raw`[^\s"{}]|\{[^\s"{}]+\}`;
const END = String.raw`(?!${WORD_PART})`;

// ── Token categories ───────────────────────────────────────────────────

/**
 * Any unquoted word. The reference `Tokenizer` splits a line on
 * whitespace, so a bare word is as valid a positional argument as a
 * quoted string: `container "C" "d" Java`, `a -> b "uses" HTTPS`,
 * `!var name abc`. Identifiers, URLs and every keyword belong here.
 */
export const BareWord = createToken({ name: "BareWord", pattern: Lexer.NA });

/** A positional value — a quoted string or a {@link BareWord}. */
export const Value = createToken({ name: "Value", pattern: Lexer.NA });

// ── Literals ───────────────────────────────────────────────────────────

/** `"..."` — double-quoted string with backslash escapes. A string that
 * is not closed ends with its line, as in the reference tokenizer. */
export const StringLiteral = createToken({
  name: "StringLiteral",
  pattern: /"(?:[^"\\\r\n]|\\"|\\(?!"))*"?/,
  categories: [Value],
});

/** `"""..."""` — Structurizr DSL text block. Greedily multi-line. The
 * pattern goes BEFORE `StringLiteral` so triple-quote opens are not
 * misread as empty string + content + empty string. */
export const TextBlock = createToken({
  name: "TextBlock",
  categories: [Value],
  pattern: /"""[\s\S]*?"""/,
});

/** An opening `"""` that is never closed — see
 * {@link UnterminatedBlockComment}. */
export const UnterminatedTextBlock = createToken({
  name: "UnterminatedTextBlock",
  pattern: /"""[\s\S]*/,
  line_breaks: true,
});

/** Bare URL token used by official DSL forms such as
 * `url https://example.com`. Kept narrower than "any bare value" so
 * identifiers and include paths stay context-specific. */
export const UrlLiteral = createToken({
  name: "UrlLiteral",
  pattern: new RegExp(
    String.raw`[a-zA-Z][a-zA-Z0-9+.-]{0,32}:\/\/[^\s{}"]+${END}`,
  ),
  categories: [BareWord, Value],
});

// ── Operators and punctuation ──────────────────────────────────────────

export const NoRelationship = createToken({
  name: "NoRelationship",
  pattern: /-\/>/,
});

export const Relationship = createToken({
  name: "Relationship",
  pattern: /->/,
});

/** Relationship archetype usage — `a --https-> b`. `preParse` rewrites
 *  it to `Relationship`, so the grammar never sees it. */
export const ArchetypeRelationship = createToken({
  name: "ArchetypeRelationship",
  pattern: /--\w[\w-]*?->/,
});

export const LBrace = createToken({
  name: "LBrace",
  pattern: /\{(?![^\s"{}]+\})/,
});
export const RBrace = createToken({ name: "RBrace", pattern: /\}/ });
export const Equals = createToken({
  name: "Equals",
  pattern: new RegExp(`=${END}`),
});

/**
 * Any other word: `C#`, `queue,tagToBe`, `/`, `team@acme.org`. The first
 * character is a positive class, as chevrotain cannot index a negated one.
 */
export const Word = createToken({
  name: "Word",
  pattern: new RegExp(
    String.raw`(?:[!#-z|~-\u009F\u00A1-\u167F\u1681-\u1FFF\u200B-\u2027\u202A-\u202E\u2030-\u205E\u2060-\u2FFF\u3001-\uFEFE\uFF00-\uFFFF]|\{[^\s"{}]+\})(?:${WORD_PART})*`,
  ),
  categories: [BareWord, Value],
});

// ── Identifier ─────────────────────────────────────────────────────────

/**
 * Identifier per `IdentifiersRegister.IDENTIFIER_PATTERN`:
 * `\w[a-zA-Z0-9_-]*`. The reference forbids period and slash inside
 * a single identifier — both come up downstream (period as the
 * hierarchical-reference separator, slash inside `!include` and
 * `extends` path arguments).
 *
 * We widen the lexical pattern to accept both forms as one token:
 *   - `bank.api.controller` — hierarchical reference, split on `.` in toModel
 *   - `path/to/file.dsl` — bare relative path argument to `!include`/`extends`
 *   - `.`, `./docs`, `../adr` — path arguments of `!docs` and the like
 * The grammar then accepts the same `Identifier` token in identifier
 * slots and in path slots; downstream code disambiguates by context.
 */
export const Identifier = createToken({
  name: "Identifier",
  pattern: new RegExp(
    String.raw`(?:\w|\.{1,2}(?![^/\s]))[a-zA-Z0-9_./-]*${END}`,
  ),
  categories: [BareWord, Value],
});

// ── Directives (start with `!`) ────────────────────────────────────────

/** Helper to declare a `!keyword` directive, in any case. */
const directive = (name: string, lexeme: string) =>
  createToken({ name, pattern: new RegExp(lexeme + END, "i") });

export const BangInclude = directive("BangInclude", "!include");
export const BangIncludeUrl = directive("BangIncludeUrl", "!includeurl");
export const BangConst = directive("BangConst", "!const");
export const BangVar = directive("BangVar", "!var");
export const BangConstantHardError = directive(
  "BangConstantHardError",
  "!constant",
);
export const BangIdentifiers = directive("BangIdentifiers", "!identifiers");
export const BangImpliedRelationships = directive(
  "BangImpliedRelationships",
  "!impliedRelationships",
);
export const BangDocs = directive("BangDocs", "!docs");
export const BangDecisions = directive("BangDecisions", "!decisions");
export const BangPlugin = directive("BangPlugin", "!plugin");
export const BangScript = directive("BangScript", "!script");
export const BangAdrs = directive("BangAdrs", "!adrs");
export const BangComponents = directive("BangComponents", "!components");
export const BangRefHardError = directive("BangRefHardError", "!ref");
export const BangExtendHardError = directive("BangExtendHardError", "!extend");
export const BangElementSelector = directive("BangElementSelector", "!element");
export const BangElementsSelector = directive(
  "BangElementsSelector",
  "!elements",
);
export const BangRelationshipSelector = directive(
  "BangRelationshipSelector",
  "!relationship",
);
export const BangRelationshipsSelector = directive(
  "BangRelationshipsSelector",
  "!relationships",
);

/** Every `!directive`. */
export const DIRECTIVES = [
  BangInclude,
  BangIncludeUrl,
  BangConst,
  BangVar,
  BangConstantHardError,
  BangIdentifiers,
  BangImpliedRelationships,
  BangDocs,
  BangDecisions,
  BangPlugin,
  BangScript,
  BangAdrs,
  BangComponents,
  BangRefHardError,
  BangExtendHardError,
  BangElementSelector,
  BangElementsSelector,
  BangRelationshipSelector,
  BangRelationshipsSelector,
];

// ── Keywords ───────────────────────────────────────────────────────────

/**
 * Helper to declare a keyword. It is case-sensitive here, because the lexer
 * cannot tell a keyword from an identifier such as `NAME`; the reference
 * ignores case, which `normalizeKeywordCase` does where a keyword can stand.
 */
const keyword = (name: string, lexeme: string) =>
  createToken({
    name,
    pattern: new RegExp(lexeme + END),
    categories: [BareWord, Value],
  });

// Workspace / model structure
export const Workspace = keyword("Workspace", "workspace");
export const Extends = keyword("Extends", "extends");
export const Model = keyword("Model", "model");
export const Archetypes = keyword("Archetypes", "archetypes");

// Elements
export const Person = keyword("Person", "person");
export const SoftwareSystem = keyword("SoftwareSystem", "softwareSystem");
export const Container = keyword("Container", "container");
export const Component = keyword("Component", "component");
export const Group = keyword("Group", "group");
/** `element` (CustomElement). Reference `CustomElementParser` accepts
 * `element <name> [metadata] [description] [tags]`. */
export const Element = keyword("Element", "element");

// Element body statements
export const Name = keyword("Name", "name");
export const Description = keyword("Description", "description");
export const Technology = keyword("Technology", "technology");
export const Tags = keyword("Tags", "tags");
export const Tag = keyword("Tag", "tag");
export const Url = keyword("Url", "url");
export const Properties = keyword("Properties", "properties");
export const Perspectives = keyword("Perspectives", "perspectives");
export const Metadata = keyword("Metadata", "metadata");
export const This = keyword("This", "this");

// Deployment (parsed-then-info-issue)
export const DeploymentEnvironment = keyword(
  "DeploymentEnvironment",
  "deploymentEnvironment",
);
export const DeploymentNode = keyword("DeploymentNode", "deploymentNode");
export const DeploymentGroup = keyword("DeploymentGroup", "deploymentGroup");
export const InfrastructureNode = keyword(
  "InfrastructureNode",
  "infrastructureNode",
);
export const SoftwareSystemInstance = keyword(
  "SoftwareSystemInstance",
  "softwareSystemInstance",
);
export const ContainerInstance = keyword(
  "ContainerInstance",
  "containerInstance",
);
export const InstanceOf = keyword("InstanceOf", "instanceOf");
export const HealthCheck = keyword("HealthCheck", "healthCheck");

// Opaque blocks (stripped by `preParse.ts`)
export const Views = keyword("Views", "views");
export const Styles = keyword("Styles", "styles");
export const Configuration = keyword("Configuration", "configuration");
export const Branding = keyword("Branding", "branding");
export const Terminology = keyword("Terminology", "terminology");
export const Themes = keyword("Themes", "themes");
export const Theme = keyword("Theme", "theme");

// Hard-removed (reference throws; we match to keep aligned)
export const EnterpriseHardError = keyword("EnterpriseHardError", "enterprise");

/** Bare `impliedRelationships <value>` form — `!impliedRelationships`
 *  is the `BangImpliedRelationships` directive token above. The
 *  reference dispatch (`StructurizrDslParser.java`) accepts both
 *  spellings via `equalsIgnoreCase` against `!impliedRelationships`
 *  and its bang-stripped variant. */
export const ImpliedRelationships = keyword(
  "ImpliedRelationships",
  "impliedRelationships",
);

// ── Token order matters — longest-match-first ─────────────────────────

/**
 * The order chevrotain tries tokens. Higher in the list = tried first.
 * Rules of thumb:
 *  - skipped trivia first (cheap to discard)
 *  - text block `"""` before `StringLiteral` (longer prefix)
 *  - multi-char operators (`-/>`, `->`) before single chars
 *  - directives, keywords, then `Identifier`, then any other `Word`
 */
export const allTokens = [
  // Categories (match nothing themselves)
  BareWord,
  Value,

  // Whitespace / comments (skipped)
  WhiteSpace,
  Newline,
  LineComment,
  BlockComment,
  UnterminatedBlockComment,

  // Literals
  TextBlock,
  UnterminatedTextBlock,
  StringLiteral,
  UrlLiteral,

  // Operators / punctuation
  ArchetypeRelationship,
  NoRelationship,
  Relationship,
  LBrace,
  RBrace,
  Equals,

  // !directives
  BangIncludeUrl,
  BangInclude,
  BangConstantHardError,
  BangConst,
  BangVar,
  BangIdentifiers,
  BangImpliedRelationships,
  BangDocs,
  BangDecisions,
  BangPlugin,
  BangScript,
  BangAdrs,
  BangComponents,
  BangRefHardError,
  BangExtendHardError,
  BangElementsSelector,
  BangElementSelector,
  BangRelationshipsSelector,
  BangRelationshipSelector,

  // Keywords
  Workspace,
  Extends,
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
  Metadata,
  This,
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

  // Last among text tokens: whatever word nothing above took
  Identifier,
  Word,
];

/** The chevrotain Lexer instance. Re-used across parse calls. */
export const StructurizrLexer = new Lexer(allTokens, {
  // Position tracking is mandatory for our SourceLocation contract.
  positionTracking: "full",
  skipValidations: skipGrammarValidations,
});
