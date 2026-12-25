import type { Stats } from "node:fs";
import fs from "node:fs/promises";

import path from "pathe";

import type { ModelBuildResult } from "../../model";
import { toIncludeError } from "../_shared/includeError";
import type { IncludePiece } from "../_shared/includeMap";
import {
  describeParseErrorAt,
  joinPieces,
  parseErrorPosition,
  remapIncludedLocations,
  sourceSpans,
} from "../_shared/includeMap";
import { SourceParseError } from "../_shared/sourceParseError";
import type { LoadResult, PlannedTexts } from "../types";
import { workspaceToModel } from "./json";
import { parseSource, quoteFinder } from "./parser";
import { StructurizrLexer } from "./parser/tokens";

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
  if (!/^!include/i.test(trimmed)) return undefined;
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
  /^\s*!(?:const|var)\s+"?([\w.-]+)"?\s+("(?:[^"\\]|\\.)*"|[^\s"]\S*)\s*$/i;
const SUBSTITUTION = /\$\{([a-zA-Z0-9_.-]+)\}/gu;

/**
 * Constants seen so far while expanding includes. Structurizr inlines
 * `!include`d files, so a `!const` declared above an `!include` — in
 * the same file or in a parent — is visible inside the included file,
 * including in its own `!include` paths.
 */
type IncludeConstants = Map<string, string>;

/** Longer than any path: `!var A "${A}${A}"` repeated doubles it. */
const MAX_CONSTANT = 100_000;

const substituteConstants = (
  text: string,
  constants: IncludeConstants,
): string => {
  let size = 0;
  return text.replaceAll(SUBSTITUTION, (raw, name: string) => {
    const value = constants.get(name);
    if (value === undefined || size + value.length > MAX_CONSTANT) return raw;
    size += value.length;
    return value;
  });
};

const recordConstant = (line: string, constants: IncludeConstants): void => {
  const m = CONST_DECLARATION.exec(line);
  if (!m) return;
  constants.set(m[1], substituteConstants(stripQuoted(m[2]), constants));
};

/**
 * Read `file` as UTF-8. A UTF-16 file decodes to garbage that fails
 * with a confusing lexer or JSON error, so name the real problem.
 */
const readUtf8 = async (
  file: string,
  texts?: PlannedTexts,
): Promise<string> => {
  const planned = texts?.get(file);
  if (planned !== undefined) return planned;
  const bytes = await fs.readFile(file);
  const head = bytes.subarray(0, 2).toString("hex");
  if (head === "fffe" || head === "feff") {
    throw new Error(`${file}: file is UTF-16 encoded; save it as UTF-8`);
  }
  return bytes.toString("utf8");
};

const loadJson = async (
  filepath: string,
  texts?: PlannedTexts,
): Promise<ModelBuildResult> => {
  const data = (await readUtf8(filepath, texts)).replace(/^\uFEFF/u, "");
  return workspaceToModel(JSON.parse(data));
};

/** What a link in an included directory leads to. */
const followLink = async (link: string): Promise<Stats> => {
  try {
    return await fs.stat(link);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== "ENOENT" && code !== "ELOOP") throw error;
    throw new Error(
      `Structurizr DSL !include: ${link} is a broken symbolic link to ${await fs.readlink(link)}. Fix the link or remove it from the included directory.`,
      { cause: error },
    );
  }
};

/** A directory includes every file below it, in the order of their paths,
 *  links followed. Names compare by code unit, as in the reference: `B`,
 *  `_`, `a`. */
const expandDslIncludePath = async (
  includePath: string,
  expansion: Expansion,
): Promise<IncludePiece[]> => {
  const stat = await fs.stat(includePath);
  if (stat.isDirectory()) {
    const { directories } = expansion;
    const real = await fs.realpath(includePath);
    if (directories.has(real)) {
      throw new Error(
        `Structurizr DSL include cycle detected: ${includePath} leads back to ${real}`,
      );
    }
    directories.add(real);
    const entries = await fs.readdir(includePath, { withFileTypes: true });
    const parts: IncludePiece[] = [];
    for (const entry of entries
      .filter((e) => !e.name.startsWith("."))
      .sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const file = path.join(includePath, entry.name);
      const kind = entry.isSymbolicLink() ? await followLink(file) : entry;
      if (!kind.isFile() && !kind.isDirectory()) continue;
      if (parts.length > 0) parts.push({ text: "\n" });
      // Not a spread: a file may have more lines than a call takes arguments.
      for (const piece of await expandDslIncludePath(file, expansion)) {
        parts.push(piece);
      }
    }
    directories.delete(real);
    return parts;
  }
  return expandDslIncludes(includePath, expansion);
};

/** What `workspace extends` pulled in while expanding a file. */
interface ExtendedState {
  parents: number;
  base?: ModelBuildResult;
}

interface ExtendsClause {
  /** Range of `extends <target>` in the file. */
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly column: number;
  readonly target: string;
}

const EXTENDS_TARGET = /\s+(?:"([^"\n]*)"|([^\s{"]+))/uy;

/** The `extends <file>` of the workspace declared in `text`. */
const findExtends = (text: string): ExtendsClause | undefined => {
  if (!/\bextends\s/iu.test(text)) return undefined;
  const { tokens } = StructurizrLexer.tokenize(text);
  const header = tokens.findIndex((t) => /^workspace$/iu.test(t.image));
  if (header === -1) return undefined;
  const keyword = tokens
    .slice(header + 1, header + 4)
    .find((t) => /^extends$/iu.test(t.image));
  if (!keyword) return undefined;
  EXTENDS_TARGET.lastIndex = keyword.startOffset + keyword.image.length;
  const match = EXTENDS_TARGET.exec(text);
  if (!match) return undefined;
  return {
    start: keyword.startOffset,
    end: EXTENDS_TARGET.lastIndex,
    line: keyword.startLine ?? 1,
    column: keyword.startColumn ?? 1,
    target: match[1] ?? match[2],
  };
};

/**
 * Pieces of the workspace `clause` names, to be placed in front of the
 * file: identifiers, constants and archetypes carry over by being in
 * the same text. A JSON parent has no text and goes into `state.base`.
 * `undefined` for a URL — aact downloads nothing.
 */
const expandParent = async (
  file: string,
  clause: ExtendsClause,
  expansion: Expansion,
): Promise<IncludePiece[] | undefined> => {
  const target = substituteConstants(clause.target, expansion.constants);
  if (HTTP_URL_RE.test(target)) return undefined;
  const parent = path.resolve(path.dirname(file), target);
  try {
    if ((await fs.stat(parent)).isDirectory()) {
      throw new Error(
        `${file}:${clause.line}: workspace extends "${target}": ${parent} is a directory, a single file is expected`,
      );
    }
    if (target.toLowerCase().endsWith(".json")) {
      expansion.extended.base = await loadJson(parent, expansion.texts).catch(
        (error: unknown) => {
          if (!(error instanceof SyntaxError)) throw error;
          throw new Error(
            `${file}:${clause.line}:${clause.column} extends ${parent}, which is not valid JSON: ${error.message}`,
          );
        },
      );
      return [];
    }
    const pieces = await expandDslIncludes(parent, expansion);
    expansion.extended.parents += 1;
    return [...pieces, { text: "\n" }];
  } catch (error) {
    throw toIncludeError(
      error,
      {
        missingPath: parent,
        target,
        includedFrom: file,
        line: clause.line,
        column: clause.column,
      },
      "Structurizr DSL",
      "workspace extends",
    );
  }
};

/** State shared by the files that make up one workspace. */
interface Expansion {
  readonly texts?: PlannedTexts;
  readonly stack: Set<string>;
  /** Real paths of the included directories being read. */
  readonly directories: Set<string>;
  readonly constants: IncludeConstants;
  readonly extended: ExtendedState;
  /** Files read and characters taken so far, against the budget. */
  files: number;
  chars: number;
}

/** Files that include the next one twice grow the text exponentially. */
const MAX_INCLUDED_FILES = 10_000;
const MAX_EXPANDED_CHARS = 64 * 1024 * 1024;

const expandDslIncludes = async (
  filepath: string,
  expansion: Expansion,
): Promise<IncludePiece[]> => {
  const { stack, constants } = expansion;
  const absPath = path.resolve(filepath);
  if (stack.has(absPath)) {
    throw new Error(`Structurizr DSL include cycle detected: ${absPath}`);
  }

  stack.add(absPath);
  try {
    // A UTF-8 BOM stays in the text — the lexer skips it as whitespace,
    // so offsets keep matching the file on disk.
    let text = await readUtf8(absPath, expansion.texts);
    expansion.files += 1;
    expansion.chars += text.length;
    if (
      expansion.files > MAX_INCLUDED_FILES ||
      expansion.chars > MAX_EXPANDED_CHARS
    ) {
      throw new Error(
        `Structurizr DSL !include expansion exceeds ${MAX_INCLUDED_FILES} files or ${MAX_EXPANDED_CHARS / 1024 / 1024} MiB of text at ${absPath} — a file is probably included repeatedly.`,
      );
    }
    const out: IncludePiece[] = [];
    const clause = findExtends(text);
    const parent = clause && (await expandParent(absPath, clause, expansion));
    if (clause && parent) {
      for (const piece of parent) out.push(piece);
      // Blanked, so every offset in the file stays as it is.
      const blank = " ".repeat(clause.end - clause.start);
      text = text.slice(0, clause.start) + blank + text.slice(clause.end);
    }
    const blockAround = quoteFinder(text);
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
      // In a comment or a text block a directive is only text.
      const isStatement =
        !/^\s*!/.test(line) ||
        blockAround(lineOffset + line.search(/!/)) === "";
      lineOffset += line.length;
      let newline = "";
      if (line.endsWith("\r\n")) {
        newline = "\r\n";
      } else if (line.endsWith("\n")) {
        newline = "\n";
      }
      const content = newline ? line.slice(0, -newline.length) : line;
      const rawTarget = isStatement
        ? parseLocalIncludeTarget(content)
        : undefined;
      if (rawTarget === undefined) {
        if (isStatement) recordConstant(content, constants);
        out.push(piece);
        continue;
      }
      const target = substituteConstants(rawTarget, constants);

      const includePath = path.resolve(path.dirname(absPath), target);
      let expanded: IncludePiece[];
      try {
        expanded = await expandDslIncludePath(includePath, expansion);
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
      for (const piece of expanded) out.push(piece);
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
export const load = async (
  filePath: string,
  _options?: unknown,
  texts?: PlannedTexts,
): Promise<LoadResult> => {
  const filepath = path.resolve(filePath);
  // Dispatch on extension. `.dsl` (Structurizr DSL source) goes
  // through the chevrotain parser; anything else is read as the JSON
  // export (structurizr-cli / Structurizr workspace.json).
  if (filepath.toLowerCase().endsWith(".dsl")) {
    return loadFromDsl(filepath, texts);
  }
  return loadJson(filepath, texts);
};

/**
 * Read a Structurizr DSL source file directly via the chevrotain
 * parser. Parse errors are surfaced through a thrown Error — the
 * loader contract guarantees a usable Model or an exception. Model
 * issues from the parser's own toModel pass propagate as
 * `LoadResult.issues` for the linter to render.
 */
const loadFromDsl = async (
  filepath: string,
  texts?: PlannedTexts,
): Promise<LoadResult> => {
  const extended: ExtendedState = { parents: 0 };
  const pieces = await expandDslIncludes(filepath, {
    texts,
    stack: new Set(),
    directories: new Set(),
    constants: new Map(),
    extended,
    files: 0,
    chars: 0,
  });
  const expanded = joinPieces(filepath, pieces);
  const result = parseSource(expanded.text, filepath, {
    parents: extended.parents,
    base: extended.base?.model,
  });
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
  const loaded: LoadResult = remapIncludedLocations(
    {
      model: result.model,
      issues: [...(extended.base?.issues ?? []), ...result.issues],
    },
    expanded,
  );
  return {
    ...loaded,
    sources: sourceSpans(expanded),
    ...(result.selectedRelations
      ? { selectedRelations: result.selectedRelations }
      : {}),
  };
};
