import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { knownFormatNames, loadFormat } from "../formats/registry";
import { canLoad } from "../formats/types";
import type { Model, ModelIssue } from "../model";
import type { DiffSide } from "./types";

/**
 * Tooling-facing failure while resolving a diff side. The CLI maps this to
 * ToolError at the command boundary; library consumers can handle it directly.
 */
export type DiffInputErrorKind =
  | "format.unknown"
  | "model.parseError"
  | "model.sourceNotFound"
  | "model.unsupportedLoad";

export class DiffInputError extends Error {
  readonly kind: DiffInputErrorKind;
  readonly context?: Readonly<Record<string, string>>;

  constructor(
    kind: DiffInputErrorKind,
    message: string,
    context?: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = "DiffInputError";
    this.kind = kind;
    this.context = context;
  }
}

/**
 * Resolve `<arg>` to a normalized Model + provenance label for diff workflows.
 *
 * Inputs:
 *  - File path — passed straight to the loader.
 *  - Git ref — `<ref>:<path>`; the ref's tree for the source's directory
 *    is materialized to a scratch directory so relative includes resolve
 *    at the ref too.
 *  - `-` — stdin; materialized to a scratch file and requires formatOverride.
 */

const WINDOWS_ABSOLUTE_PATH = /^[a-zA-Z]:[\\/]/;

const isGitRef = (arg: string): boolean =>
  arg.includes(":") &&
  !WINDOWS_ABSOLUTE_PATH.test(arg) &&
  !arg.startsWith("./") &&
  !arg.startsWith("../") &&
  !path.isAbsolute(arg);

const splitGitRef = (arg: string): { ref: string; path: string } => {
  const idx = arg.indexOf(":");
  return { ref: arg.slice(0, idx), path: arg.slice(idx + 1) };
};

/**
 * Path part of a `<ref>:<path>` argument as git expects it. Git object
 * paths always use `/`; on Windows a user naturally types
 * `HEAD:docs\arch.puml`, which `git show` would treat as one file name
 * containing a backslash. Elsewhere `\` is a legal file-name character
 * and is kept.
 */
export const toGitObjectPath = (
  gitPath: string,
  platform: NodeJS.Platform = process.platform,
): string => (platform === "win32" ? gitPath.replaceAll("\\", "/") : gitPath);

const runGit = (
  args: readonly string[],
  cwd: string | undefined,
  env?: NodeJS.ProcessEnv,
): string =>
  execFileSync(
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- git is universally PATH-installed; aact is itself a CLI users invoke from a shell.
    "git",
    args,
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(cwd ? { cwd } : {}),
      ...(env ? { env: { ...process.env, ...env } } : {}),
    },
  );

const errorMessage = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).trim();

interface GitObject {
  /** `blob` for a file, `tree` for a directory. */
  readonly type: string;
  /** Path of the object relative to the repository root, `/`-separated. */
  readonly repoPath: string;
  /** Absolute path of the repository's working tree. */
  readonly toplevel: string;
}

/**
 * Resolve `<ref>:<path>` to an object type and a root-relative path.
 * Git reads a path starting with `./` or `../` relative to the current
 * directory and any other path relative to the repository root; the
 * root-relative form is what the later tree reads need.
 */
const resolveGitObject = (
  ref: string,
  gitPath: string,
  cwd?: string,
): GitObject => {
  const objectPath = toGitObjectPath(gitPath);
  try {
    const type = runGit(["cat-file", "-t", `${ref}:${objectPath}`], cwd).trim();
    const [toplevel, prefix = ""] = runGit(
      ["rev-parse", "--show-toplevel", "--show-prefix"],
      cwd,
    ).split("\n");
    const isRelative =
      objectPath.startsWith("./") || objectPath.startsWith("../");
    const repoPath = path.posix.normalize(
      isRelative ? `${prefix}${objectPath}` : objectPath,
    );
    return { type, repoPath, toplevel };
  } catch (error) {
    throw new DiffInputError(
      "model.sourceNotFound",
      `git ref "${ref}:${gitPath}" not found (${errorMessage(error)})`,
      { ref, path: gitPath },
    );
  }
};

/**
 * Write the ref's tree for the source's directory (the directory itself
 * for a tree, the file's parent for a blob) into `scratchDir`, so
 * relative `!include`s, Structurizr includes, compose `include:` and
 * kubernetes directories resolve against the ref rather than the
 * working tree. Uses a throwaway index file — the repository's own
 * index and working tree are never touched. Returns the path to load.
 */
const materializeGitRef = (
  ref: string,
  object: GitObject,
  scratchDir: string,
): string => {
  const isTree = object.type === "tree";
  const dir = isTree ? object.repoPath : path.posix.dirname(object.repoPath);
  const treeish = `${ref}:${dir === "." ? "" : dir}`;
  // Keep the directory's own name: loaders that derive a workspace name
  // from it (compose, kubernetes) then match the working-tree side.
  const dirName =
    dir === "." ? path.basename(object.toplevel) : path.posix.basename(dir);
  const outDir = path.join(scratchDir, "tree", dirName);
  const env = { GIT_INDEX_FILE: path.join(scratchDir, "index") };
  const cwd = object.toplevel;
  try {
    runGit(["read-tree", treeish], cwd, env);
    runGit(
      [
        "checkout-index",
        "--all",
        "--force",
        // checkout-index joins the prefix and the entry path verbatim.
        `--prefix=${outDir.replaceAll("\\", "/")}/`,
      ],
      cwd,
      env,
    );
  } catch (error) {
    throw new DiffInputError(
      "model.sourceNotFound",
      `git ref "${treeish}" could not be read (${errorMessage(error)})`,
      { ref, path: object.repoPath },
    );
  }
  return isTree
    ? outDir
    : path.join(outDir, path.posix.basename(object.repoPath));
};

const readStdin = (): string => readFileSync(0, "utf8");

/**
 * Suffix for the stdin scratch file so loaders that key off extension
 * still behave correctly.
 */
const stdinScratchExt = (formatHint: string): string =>
  formatHint === "model-json" ? ".aact.json" : `.${formatHint}`;

const COMPOSE_BASES = new Set([
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
]);

export const detectFormatFromPath = (
  filePath: string,
  isDirectory = false,
): string | undefined => {
  if (isDirectory) return "kubernetes";
  const base = path.basename(filePath).toLowerCase();
  const ext = path.extname(base);
  if (ext === ".puml" || ext === ".plantuml" || ext === ".iuml") {
    return "plantuml";
  }
  if (ext === ".dsl") return "structurizr";
  if (base === "workspace.json") return "structurizr";
  if (base.endsWith(".aact.json")) return "model-json";
  if (COMPOSE_BASES.has(base)) return "compose";
  return undefined;
};

export interface LoadBaselineInput {
  /** Raw argument string from the CLI or caller (file path, git ref, or "-"). */
  readonly arg: string;
  /** Explicit format override. Required for stdin and useful for ambiguous paths. */
  readonly formatOverride?: string;
  /** Label for diagnostics, usually "baseline" or "current". */
  readonly sideLabel: string;
  /** Working directory for git-ref resolution. */
  readonly cwd?: string;
  /** Per-format loader options. */
  readonly options?: unknown;
  /**
   * Format used when neither `formatOverride` nor the path decides one —
   * typically the configured `source.type`.
   */
  readonly fallbackFormat?: string;
  /**
   * Loader options keyed by format name, applied when `options` is unset
   * and the side resolves to that format. Lets a baseline share the
   * configured `source.options` (e.g. a naming transform) with the
   * current side, so the same file does not diff against itself.
   */
  readonly optionsByFormat?: Readonly<Record<string, unknown>>;
}

export interface LoadBaselineResult {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
  readonly side: DiffSide;
}

interface InspectedInput {
  /** Format inferred from the path, if any. */
  readonly detected?: string;
  /** Present for `<ref>:<path>` inputs. */
  readonly gitObject?: { readonly ref: string; readonly object: GitObject };
}

/** Validate the input argument and infer its format from the path. */
const inspectInput = (
  arg: string,
  formatOverride: string | undefined,
  sideLabel: string,
  cwd: string | undefined,
): InspectedInput => {
  if (arg === "-") {
    if (!formatOverride) {
      throw new DiffInputError(
        "format.unknown",
        `${sideLabel} reads from stdin — pass --${sideLabel}-format <fmt> to specify (${knownFormatNames().join(", ")})`,
      );
    }
    return {};
  }
  if (isGitRef(arg)) {
    const { ref, path: gitPath } = splitGitRef(arg);
    const object = resolveGitObject(ref, gitPath, cwd);
    return {
      gitObject: { ref, object },
      detected: detectFormatFromPath(gitPath, object.type === "tree"),
    };
  }
  if (!existsSync(arg)) {
    throw new DiffInputError(
      "model.sourceNotFound",
      `${sideLabel} file not found: ${arg}`,
      { path: arg },
    );
  }
  return { detected: detectFormatFromPath(arg, statSync(arg).isDirectory()) };
};

export const loadBaseline = async (
  input: LoadBaselineInput,
): Promise<LoadBaselineResult> => {
  const { arg, formatOverride, sideLabel, cwd } = input;

  const { detected, gitObject } = inspectInput(
    arg,
    formatOverride,
    sideLabel,
    cwd,
  );
  const sourceLabel = arg === "-" ? `<stdin:${sideLabel}>` : arg;

  const formatHint = formatOverride ?? detected ?? input.fallbackFormat;
  if (!formatHint) {
    throw new DiffInputError(
      "format.unknown",
      `Could not infer format for ${sideLabel} "${arg}". Pass --${sideLabel}-format <fmt> (${knownFormatNames().join(", ")})`,
      { arg },
    );
  }
  const options =
    input.options === undefined
      ? input.optionsByFormat?.[formatHint]
      : input.options;

  let format: Awaited<ReturnType<typeof loadFormat>>;
  try {
    format = await loadFormat(formatHint);
  } catch {
    throw new DiffInputError(
      "format.unknown",
      `Unknown format "${formatHint}" for ${sideLabel}. Known formats: ${knownFormatNames().join(", ")}`,
      { format: formatHint },
    );
  }
  if (!canLoad(format)) {
    throw new DiffInputError(
      "model.unsupportedLoad",
      `Format "${formatHint}" does not support load`,
      { format: formatHint },
    );
  }

  let pathForLoad = arg;
  const scratchDir =
    arg === "-" || gitObject
      ? mkdtempSync(path.join(tmpdir(), "aact-diff-"))
      : undefined;

  try {
    if (scratchDir && gitObject) {
      pathForLoad = materializeGitRef(
        gitObject.ref,
        gitObject.object,
        scratchDir,
      );
    } else if (scratchDir) {
      pathForLoad = path.join(
        scratchDir,
        `baseline${stdinScratchExt(formatHint)}`,
      );
      writeFileSync(pathForLoad, readStdin(), "utf8");
    }
    const result = await format.load(pathForLoad, options);
    return {
      model: result.model,
      issues: result.issues,
      side: { source: sourceLabel, format: formatHint },
    };
  } catch (error) {
    if (error instanceof DiffInputError) throw error;
    throw new DiffInputError(
      "model.parseError",
      `${sourceLabel}: ${errorMessage(error)}`,
      { path: sourceLabel },
    );
  } finally {
    if (scratchDir) {
      try {
        rmSync(scratchDir, { recursive: true, force: true });
      } catch {
        // Benign: temp dir gets reclaimed by the OS eventually.
      }
    }
  }
};
