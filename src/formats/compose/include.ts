import fs from "node:fs/promises";

import path from "pathe";
import { parseDocument } from "yaml";

import type { ModelIssue } from "../../model";
import {
  assertYamlParsed,
  documentToPlain,
  YAML_PARSE_OPTIONS,
  YamlParseError,
} from "../_shared/yamlSourceMap";
import type { Variables } from "./envFiles";
import { interpolateTree, readVariables } from "./envFiles";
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
  /** The files of each `include` entry, later paths over earlier ones. */
  readonly includes: readonly (readonly IncludedFile[])[];
  /** What `${NAME}` stands for; `parsed` is interpolated already. */
  readonly variables: Variables;
  /** What the paths written in the file are relative to. */
  readonly projectDir: string;
  /** Возврат `Document` ленивый — caller сам решает нужен ли CST. */
  readonly documentFactory: () => ReturnType<typeof parseDocument>;
}

export interface ResolveIncludeResult {
  /** Every file once, included ones before the file that includes them. */
  readonly files: readonly IncludedFile[];
  /** The entry file and its overrides, in order. */
  readonly project: readonly IncludedFile[];
  readonly issues: readonly ModelIssue[];
  /** `.env` files that were looked for and are not there. */
  readonly absentFiles: readonly string[];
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

/** A compose project: the main one, or one that came with `include`. */
interface Project {
  readonly variables: Variables;
  readonly directory: string;
}

interface VisitorState {
  readonly project: Project;
  /** Read the `.env` of included projects. */
  readonly implicitEnv: boolean;
  readonly visited: Map<string, IncludedFile | undefined>;
  readonly stack: readonly string[];
  readonly out: IncludedFile[];
  readonly issues: ModelIssue[];
  readonly absentFiles: string[];
}

export const loadComposeFile = async (
  absPath: string,
  { variables, directory }: Project,
): Promise<IncludedFile> => {
  const source = await fs.readFile(absPath, "utf8");
  const documentFactory = () => parseDocument(source, YAML_PARSE_OPTIONS);
  const doc = documentFactory();
  assertYamlParsed(doc, absPath, "Compose");
  const parsed = (documentToPlain(doc) ?? {}) as ParsedComposeFile;
  return Object.freeze({
    file: absPath,
    source,
    parsed: /[$\\]/u.test(source) ? interpolateTree(parsed, variables) : parsed,
    includes: [],
    variables,
    projectDir: directory,
    documentFactory,
  });
};

/** `include` runs with its own directory and `env_file`; variables of
 *  the including project win over the included one's. */
const includedProject = async (
  entry: ParsedIncludeEntry,
  firstPath: string,
  baseDir: string,
  state: VisitorState,
): Promise<Project> => {
  const { project_directory: ownDirectory, env_file: envFile } =
    typeof entry === "string" ? ({} as Record<string, undefined>) : entry;
  const directory = path.resolve(
    baseDir,
    ownDirectory ?? path.dirname(firstPath),
  );
  const outer = state.project.variables;
  if (envFile === undefined && !state.implicitEnv) {
    return { variables: outer, directory };
  }
  const files =
    envFile === undefined
      ? [path.join(directory, ".env")]
      : [envFile].flat().map((file) => path.resolve(baseDir, file));
  const optional = envFile === undefined;
  const read = await readVariables(files, outer, optional);
  state.issues.push(...read.issues);
  state.absentFiles.push(...read.absent);
  return { variables: read.variables, directory };
};

const visit = async (
  absPath: string,
  state: VisitorState,
): Promise<IncludedFile | undefined> => {
  const key = pathKey(absPath);
  if (state.stack.some((p) => pathKey(p) === key)) {
    const cycle = [...state.stack, absPath].join(" → ");
    state.issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "include-cycle",
      message: `Compose include cycle detected: ${cycle}`,
    });
    return undefined;
  }
  if (state.visited.has(key)) {
    // Included from two places: loaded once, part of both.
    return state.visited.get(key);
  }
  state.visited.set(key, undefined);

  let loaded: IncludedFile;
  try {
    loaded = await loadComposeFile(absPath, state.project);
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
    return undefined;
  }

  const baseDir = loaded.projectDir;
  const childStack = Object.freeze([...state.stack, absPath]);
  const includes: IncludedFile[][] = [];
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
    const project = await includedProject(rawEntry, paths[0], baseDir, state);
    // `path: [base.yaml, override.yaml]` — each one over the previous.
    const entry: IncludedFile[] = [];
    for (const relative of paths) {
      const file = await visit(path.resolve(baseDir, relative), {
        ...state,
        project,
        stack: childStack,
      });
      if (file) entry.push(file);
    }
    includes.push(entry);
  }

  // After children — push self. Так получаем DFS post-order:
  // deepest included file first, entry-file last.
  const file: IncludedFile = { ...loaded, includes };
  state.visited.set(key, file);
  state.out.push(file);
  return file;
};

/**
 * Load `entryFile` with everything it includes, then each of
 * `overrides` (relative to the entry file) the same way, in order.
 */
export const resolveIncludes = async (
  entryFile: string,
  overrides: readonly string[] = [],
  envFiles?: readonly string[],
): Promise<ResolveIncludeResult> => {
  const abs = path.resolve(entryFile);
  // Probe entry file существование отдельно — если самой entry нет,
  // это hard error (как у структурайзера и c4-puml). Только нечитаемые
  // ВКЛЮЧЁННЫЕ файлы превращаются в loader-warning.
  await fs.access(abs);
  const directory = path.dirname(abs);
  const { variables, issues, absent } = await readVariables(
    (envFiles ?? [".env"]).map((file) => path.resolve(directory, file)),
    new Map(),
    envFiles === undefined,
  );
  const state: VisitorState = {
    project: { variables, directory },
    implicitEnv: envFiles === undefined,
    visited: new Map(),
    stack: [],
    out: [],
    issues: [...issues],
    absentFiles: [...absent],
  };
  const project: IncludedFile[] = [];
  for (const relative of [abs, ...overrides]) {
    const file = await visit(path.resolve(directory, relative), state);
    if (file) project.push(file);
  }
  return {
    project: Object.freeze(project),
    files: Object.freeze(state.out),
    issues: Object.freeze(state.issues),
    absentFiles: Object.freeze(state.absentFiles),
  };
};
