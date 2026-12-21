import fs from "node:fs/promises";

import path from "pathe";
import { parseDocument } from "yaml";

import type { ModelIssue } from "../../model";
import {
  assertYamlParsed,
  YAML_PARSE_OPTIONS,
  YamlParseError,
} from "../_shared/yamlSourceMap";
import type { ParsedComposeFile, ParsedIncludeEntry } from "./types";

/**
 * Compose Spec 2026 native composition — `include:` top-level
 * directive. Каждая запись — путь к другому compose-файлу
 * который мерджится в текущую model.
 *
 *   include:
 *     - path: ./common/db.yml           # long form
 *       project_directory: ./common
 *       env_file: ./.env
 *     - ./shared/cache.yml              # short form
 *
 * Резолвинг:
 *  1. Рекурсивно загрузить все включённые файлы (depth-first).
 *  2. Cycle detection — храним set посещённых абсолютных путей,
 *     ToolError-like issue при cycle.
 *  3. Merge: included files грузятся ПЕРЕД current — current
 *     ключи overrides included на коллизии (per Compose Spec).
 *
 * Возвращаем плоский ordered массив `ParsedComposeFile` где первый
 * элемент — самый "включённый" (deepest), последний — entry file.
 * Caller (`toModel`) идёт по этому массиву и собирает Model
 * аккумулятивно — last-write-wins получается естественно.
 */

export interface IncludedFile {
  readonly file: string;
  readonly source: string;
  readonly parsed: ParsedComposeFile;
  /** Merged attribute by attribute over the files before it: a file from
   *  the `overrides` option, or a later path of one `include` entry. */
  readonly isOverride?: boolean;
  /** Возврат `Document` ленивый — caller сам решает нужен ли CST. */
  readonly documentFactory: () => ReturnType<typeof parseDocument>;
}

export interface ResolveIncludeResult {
  readonly files: readonly IncludedFile[];
  readonly issues: readonly ModelIssue[];
}

const normalizeIncludeEntry = (
  entry: ParsedIncludeEntry,
): readonly string[] => {
  const raw: unknown = typeof entry === "string" ? entry : entry?.path;
  const paths: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
  return paths.every((item) => typeof item === "string") ? paths : [];
};

/**
 * Dedupe / cycle key: Windows paths are case-insensitive, so `DB.yml` and
 * `db.yml` are one file there and must not be merged twice.
 */
export const pathKey = (
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): string => (platform === "win32" ? absPath.toLowerCase() : absPath);

interface VisitorState {
  readonly visited: Set<string>;
  readonly stack: readonly string[];
  readonly out: IncludedFile[];
  readonly issues: ModelIssue[];
}

export const loadComposeFile = async (
  absPath: string,
): Promise<IncludedFile> => {
  const source = await fs.readFile(absPath, "utf8");
  const documentFactory = () => parseDocument(source, YAML_PARSE_OPTIONS);
  const doc = documentFactory();
  assertYamlParsed(doc, absPath, "Compose");
  const parsed = (doc.toJSON() ?? {}) as ParsedComposeFile;
  return Object.freeze({
    file: absPath,
    source,
    parsed,
    documentFactory,
  });
};

const visit = async (
  absPath: string,
  state: VisitorState,
  isOverride = false,
): Promise<void> => {
  const key = pathKey(absPath);
  if (state.stack.some((p) => pathKey(p) === key)) {
    const cycle = [...state.stack, absPath].join(" → ");
    state.issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "include-cycle",
      message: `Compose include cycle detected: ${cycle}`,
    });
    return;
  }
  if (state.visited.has(key)) {
    // Уже видели — пропускаем, чтобы duplicate include просто
    // подмешивался один раз; merge всё равно last-write-wins
    // обеспечит current-wins.
    return;
  }
  state.visited.add(key);

  let loaded: IncludedFile;
  try {
    loaded = await loadComposeFile(absPath);
  } catch (error) {
    // A file that exists but does not parse is a tool error (exit 2),
    // like a PlantUML / Structurizr syntax error — not a skippable include.
    if (error instanceof YamlParseError) throw error;
    // The root file is the source itself: failing to read it is not a
    // skippable include but a tool error, or `aact check` passes on an
    // empty model.
    if (state.stack.length === 0) throw error;
    state.issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "include-read-error",
      message: `Failed to read include "${absPath}": ${
        error instanceof Error ? error.message : String(error)
      }`,
    });
    return;
  }

  const baseDir = path.dirname(absPath);
  const childStack = Object.freeze([...state.stack, absPath]);
  for (const rawEntry of loaded.parsed.include ?? []) {
    const paths = normalizeIncludeEntry(rawEntry);
    if (paths.length === 0) {
      state.issues.push({
        kind: "loader-warning",
        source: "compose",
        code: "include-malformed",
        message: `Compose include entry in "${absPath}" is malformed`,
      });
      continue;
    }
    // `path: [base.yaml, override.yaml]` — each one over the previous.
    for (const [index, relative] of paths.entries()) {
      await visit(
        path.resolve(baseDir, relative),
        { ...state, stack: childStack },
        index > 0,
      );
    }
  }

  // After children — push self. Так получаем DFS post-order:
  // deepest included file first, entry-file last → last-write-wins
  // при последующем merge работает корректно.
  state.out.push(isOverride ? { ...loaded, isOverride } : loaded);
};

/**
 * Load `entryFile` with everything it includes, then each of
 * `overrides` (relative to the entry file) the same way, in order.
 */
export const resolveIncludes = async (
  entryFile: string,
  overrides: readonly string[] = [],
): Promise<ResolveIncludeResult> => {
  const abs = path.resolve(entryFile);
  // Probe entry file существование отдельно — если самой entry нет,
  // это hard error (как у структурайзера и c4-puml). Только нечитаемые
  // ВКЛЮЧЁННЫЕ файлы превращаются в loader-warning.
  await fs.access(abs);
  const state: VisitorState = {
    visited: new Set<string>(),
    stack: [],
    out: [],
    issues: [],
  };
  await visit(abs, state);
  for (const override of overrides) {
    await visit(path.resolve(path.dirname(abs), override), state, true);
  }
  return {
    files: Object.freeze(state.out),
    issues: Object.freeze(state.issues),
  };
};
