import fs from "node:fs/promises";

import path from "pathe";

import { toIncludeError } from "../_shared/includeError";
import type { IncludePiece } from "../_shared/includeMap";
import {
  describeParseErrorAt,
  joinPieces,
  parseErrorPosition,
  remapIncludedLocations,
} from "../_shared/includeMap";
import { SourceParseError } from "../_shared/sourceParseError";
import type { LoadResult } from "../types";
import { workspaceToModel } from "./json";
import { parseSource } from "./parser";

const HTTP_URL_RE = /^https?:\/\//i;

const stripQuoted = (value: string): string => {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
};

const parseLocalIncludeTarget = (line: string): string | undefined => {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("!include")) return undefined;
  const raw = trimmed.slice("!include".length);
  if (raw.length === 0 || !/\s/u.test(raw[0])) return undefined;

  const value = raw.trim();
  const target =
    value.startsWith('"') || value.startsWith("'")
      ? stripQuoted(value)
      : (value.split(/\s+/u)[0] ?? "");
  if (target.length === 0 || HTTP_URL_RE.test(target)) return undefined;
  return target;
};

/** `!const NAME value` / `!var NAME value` on one line — quoted or bare
 * value. Text-block values (`"""`) never name an include path. */
const CONST_DECLARATION =
  /^\s*!(?:const|var)\s+([a-zA-Z0-9_.-]+)\s+("(?:[^"\\]|\\.)*"|[^\s"]\S*)\s*$/u;
const SUBSTITUTION = /\$\{([a-zA-Z0-9_.-]+)\}/gu;

/**
 * Constants seen so far while expanding includes. Structurizr inlines
 * `!include`d files, so a `!const` declared above an `!include` — in
 * the same file or in a parent — is visible inside the included file,
 * including in its own `!include` paths.
 */
type IncludeConstants = Map<string, string>;

const substituteConstants = (
  text: string,
  constants: IncludeConstants,
): string =>
  text.replaceAll(
    SUBSTITUTION,
    (raw, name: string) => constants.get(name) ?? raw,
  );

const recordConstant = (line: string, constants: IncludeConstants): void => {
  const m = CONST_DECLARATION.exec(line);
  if (!m) return;
  constants.set(m[1], substituteConstants(stripQuoted(m[2]), constants));
};

/**
 * Read `file` as UTF-8. A UTF-16 file decodes to garbage that fails
 * with a confusing lexer or JSON error, so name the real problem.
 */
const readUtf8 = async (file: string): Promise<string> => {
  const bytes = await fs.readFile(file);
  const head = bytes.subarray(0, 2).toString("hex");
  if (head === "fffe" || head === "feff") {
    throw new Error(`${file}: file is UTF-16 encoded; save it as UTF-8`);
  }
  return bytes.toString("utf8");
};

const expandDslIncludePath = async (
  includePath: string,
  stack: Set<string>,
  constants: IncludeConstants,
): Promise<IncludePiece[]> => {
  const stat = await fs.stat(includePath);
  if (stat.isDirectory()) {
    const entries = await fs.readdir(includePath, { withFileTypes: true });
    const parts: IncludePiece[] = [];
    for (const [i, entry] of entries
      .filter((e) => e.isFile() && !e.name.startsWith("."))
      .sort((a, b) => a.name.localeCompare(b.name))
      .entries()) {
      if (i > 0) parts.push({ text: "\n" });
      parts.push(
        ...(await expandDslIncludes(
          path.join(includePath, entry.name),
          stack,
          constants,
        )),
      );
    }
    return parts;
  }
  return expandDslIncludes(includePath, stack, constants);
};

const expandDslIncludes = async (
  filepath: string,
  stack = new Set<string>(),
  constants: IncludeConstants = new Map(),
): Promise<IncludePiece[]> => {
  const absPath = path.resolve(filepath);
  if (stack.has(absPath)) {
    throw new Error(`Structurizr DSL include cycle detected: ${absPath}`);
  }

  stack.add(absPath);
  try {
    // A UTF-8 BOM stays in the text — the lexer skips it as whitespace,
    // so offsets keep matching the file on disk.
    const text = await readUtf8(absPath);
    const out: IncludePiece[] = [];
    let lineNumber = 0;
    let lineOffset = 0;
    for (const line of text.split(/(?<=\n)/u)) {
      lineNumber += 1;
      const piece: IncludePiece = {
        text: line,
        file: absPath,
        offset: lineOffset,
        line: lineNumber,
      };
      lineOffset += line.length;
      let newline = "";
      if (line.endsWith("\r\n")) {
        newline = "\r\n";
      } else if (line.endsWith("\n")) {
        newline = "\n";
      }
      const content = newline ? line.slice(0, -newline.length) : line;
      const rawTarget = parseLocalIncludeTarget(content);
      if (rawTarget === undefined) {
        recordConstant(content, constants);
        out.push(piece);
        continue;
      }
      const target = substituteConstants(rawTarget, constants);

      const includePath = path.resolve(path.dirname(absPath), target);
      let expanded: IncludePiece[];
      try {
        expanded = await expandDslIncludePath(includePath, stack, constants);
      } catch (error) {
        // Name the missing include, not the workspace file that
        // references it — the latter is the one file that does exist.
        throw toIncludeError(
          error,
          {
            missingPath: includePath,
            target,
            includedFrom: absPath,
            line: lineNumber,
            column: content.length - content.trimStart().length + 1,
          },
          "Structurizr DSL",
        );
      }
      out.push(...expanded);
      if (newline && !(expanded.at(-1)?.text.endsWith("\n") ?? false)) {
        out.push({ text: newline });
      }
    }
    return out;
  } finally {
    stack.delete(absPath);
  }
};

/**
 * Structurizr workspace (`.dsl` source or `workspace.json` export) →
 * Model. The JSON walker lives in `./json.ts`; it mirrors the DSL
 * loader so both sources of one architecture give the same Model.
 */
export const load = async (filePath: string): Promise<LoadResult> => {
  const filepath = path.resolve(filePath);
  // Dispatch on extension. `.dsl` (Structurizr DSL source) goes
  // through the chevrotain parser; anything else is read as the JSON
  // export (structurizr-cli / Structurizr workspace.json).
  if (filepath.toLowerCase().endsWith(".dsl")) {
    return loadFromDsl(filepath);
  }
  const data = (await readUtf8(filepath)).replace(/^\uFEFF/u, "");
  return workspaceToModel(JSON.parse(data));
};

/**
 * Read a Structurizr DSL source file directly via the chevrotain
 * parser. Parse errors are surfaced through a thrown Error — the
 * loader contract guarantees a usable Model or an exception. Model
 * issues from the parser's own toModel pass propagate as
 * `LoadResult.issues` for the linter to render.
 */
const loadFromDsl = async (filepath: string): Promise<LoadResult> => {
  const expanded = joinPieces(filepath, await expandDslIncludes(filepath));
  const result = parseSource(expanded.text, filepath);
  if (result.parseErrors.length > 0) {
    const summary = result.parseErrors
      .slice(0, 5)
      .map(
        (e) => `  ${describeParseErrorAt(filepath, expanded, e)} ${e.message}`,
      )
      .join("\n");
    const more =
      result.parseErrors.length > 5
        ? `\n  ...and ${result.parseErrors.length - 5} more.`
        : "";
    throw new SourceParseError(
      `Failed to parse Structurizr DSL ${filepath}:\n${summary}${more}`,
      parseErrorPosition(filepath, expanded, result.parseErrors[0]),
    );
  }
  return remapIncludedLocations(
    { model: result.model, issues: result.issues },
    expanded,
  );
};
