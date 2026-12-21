/**
 * Public entry point for the C4-PlantUML chevrotain parser.
 *
 *   parseSource(text, filePath)
 *     → preParse  (strip non-C4 material, preserve source offsets)
 *     → tokenise  (chevrotain lexer)
 *     → parse     (CST)
 *     → AST       (visitor)
 *     → Model     (toModel)
 *     → LoadResult
 *
 * The pipeline mirrors the Structurizr parser's `index.ts` so callers
 * can swap formats by changing import paths only — same return shape,
 * same error semantics. PUML-specific bits:
 *
 *   - PUML has no `workspace` block, so `Model.workspace` is always
 *     undefined.
 *   - preParse strips opaque macros, preprocessor directives,
 *     PlantUML native syntax, and deployment blocks BEFORE lex — that
 *     way the chevrotain lexer never sees `!include https://...` or
 *     `LAYOUT_WITH_LEGEND()` and doesn't need a token for them.
 *   - preParse emits `PreParseIssue`s with `info` severity for
 *     deployment-block strip and multi-diagram trim; they surface
 *     here as `ChevrotainParseError`s with `severity: "info"`-style
 *     framing so the CLI can show "N deployment blocks ignored".
 */

import { buildModel } from "../../../model";
import type { LoadResult } from "../../types";
import { c4PumlParser } from "./parser";
import type { PreParseIssue } from "./preParse";
import { preParse } from "./preParse";
import { C4PumlLexer } from "./tokens";
import { toModel } from "./toModel";
import { buildAst } from "./visitor";

/** Control and invisible characters spelled out, so an error about a
 *  bare `\r` or a zero-width space does not read `-><-`. */
const escapeInvisible = (message: string): string =>
  message.replaceAll(
    // Matching control characters is the point here. `\n` stays: the
    // parser's multi-line messages use it.
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00A0\u00AD\u180E\u2000-\u200F\u2028-\u202F\u205F-\u2064\u3000\uFEFF]/gu,
    (ch) => {
      if (ch === "\r") return String.raw`\r`;
      if (ch === "\t") return String.raw`\t`;
      const hex = ch.codePointAt(0)!.toString(16).toUpperCase();
      return String.raw`\u` + hex.padStart(4, "0");
    },
  );

const emptyModel = (): LoadResult["model"] =>
  buildModel({ elements: [], boundaries: [], rootBoundaryNames: [] }).model;

export interface ChevrotainParseError {
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export interface ChevrotainParseResult extends LoadResult {
  /** Lex + parse errors aggregated for the CLI. Empty on a clean parse. */
  readonly parseErrors: readonly ChevrotainParseError[];
  /** Info-level notes from preParse (deployment blocks ignored, second
   *  diagram trimmed). Kept separate from `parseErrors` so the CLI can
   *  surface them at the right severity. */
  readonly preParseIssues: readonly PreParseIssue[];
}

/**
 * Parse a C4-PlantUML source string. `filePath` is recorded on every
 * `SourceLocation` for downstream diagnostics — it need NOT exist on
 * disk. Returns the Model + aggregated diagnostics; nothing here
 * throws so callers can render multiple errors in one pass.
 */
export const parseSource = (
  text: string,
  filePath: string,
  /** Macros left unexpanded by the preprocessor. */
  skipCalls?: ReadonlySet<string>,
): ChevrotainParseResult => {
  // 1. Strip preprocessor / opaque / deployment / multi-diagram noise.
  //    Byte-length preserved — every offset on every downstream AST
  //    range still points at the right character in the original
  //    user file.
  const pre = preParse(text, filePath, skipCalls);
  if (pre.errors.length > 0) {
    return {
      model: emptyModel(),
      issues: [],
      parseErrors: pre.errors,
      preParseIssues: pre.issues,
    };
  }

  // 2. Tokenize.
  const lex = C4PumlLexer.tokenize(pre.text);

  // 3–5. Parse → CST → AST → Model. `preParse` extracted the
  //    SetPropertyHeader / AddProperty / WithoutPropertyHeader rows by
  //    target-line so the lowering attaches them as
  //    `Element.properties` / `Relation.properties` once it knows each
  //    node's sourceLocation. The passes recurse per nesting level;
  //    preParse already caps `{ … }` depth, and anything else nested
  //    deep enough to overflow the stack is reported, not thrown.
  let parserErrors: typeof c4PumlParser.errors;
  let result: ReturnType<typeof toModel>;
  try {
    c4PumlParser.input = lex.tokens;
    const cst = c4PumlParser.pumlFile();
    parserErrors = c4PumlParser.errors;
    const ast = buildAst(cst, filePath);
    result = toModel(ast, {
      attachedProperties: pre.attachedProperties,
      simpleConstants: pre.simpleConstants,
    });
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return {
      model: emptyModel(),
      issues: [],
      parseErrors: [
        { message: `Source nested too deeply to parse (${error.message}).` },
      ],
      preParseIssues: pre.issues,
    };
  }

  // 6. Aggregate lex + parse errors.
  const parseErrors: ChevrotainParseError[] = [];
  for (const err of lex.errors) {
    parseErrors.push({
      message: escapeInvisible(err.message),
      line: err.line ?? undefined,
      column: err.column ?? undefined,
    });
  }
  for (const err of parserErrors as readonly {
    message?: string;
    token?: { startLine?: number; startColumn?: number };
  }[]) {
    parseErrors.push({
      message: escapeInvisible(err.message ?? "Parser error"),
      line: err.token?.startLine,
      column: err.token?.startColumn,
    });
  }

  return {
    model: result.model,
    issues: result.issues,
    parseErrors,
    preParseIssues: pre.issues,
  };
};

export type { PreParseIssue } from "./preParse";
