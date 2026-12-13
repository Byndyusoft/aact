import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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

interface LoadResultLike {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
}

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
 *  - Git ref — `<ref>:<path>`; the entry and, on demand, each include it
 *    reaches are written from the ref to a scratch mirror of the
 *    repository, so relative includes resolve at the ref too.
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
  cwd?: string,
  input?: string,
): Buffer =>
  execFileSync(
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- git is universally PATH-installed; aact is itself a CLI users invoke from a shell.
    "git",
    args,
    {
      stdio: ["pipe", "pipe", "pipe"],
      // Blob batches for a directory source can exceed the 1 MiB default.
      maxBuffer: 1024 ** 3,
      ...(input === undefined ? {} : { input }),
      ...(cwd ? { cwd } : {}),
    },
  );

const runGitText = (args: readonly string[], cwd?: string): string =>
  runGit(args, cwd).toString("utf8");

/** `--end-of-options` landed in git 2.24; older gits reject the flag. */
const END_OF_OPTIONS_SINCE: readonly [number, number] = [2, 24];

let endOfOptionsCache: readonly string[] | undefined;

/**
 * Separator placed before user-supplied revisions so a ref can never be
 * read as an option. Empty on a git too old to know it — `assertSafeRef`
 * already rejects a leading `-`, which is the case it guards.
 */
export const endOfOptions = (version?: string): readonly string[] => {
  if (version === undefined && endOfOptionsCache) return endOfOptionsCache;
  let text = version;
  if (text === undefined) {
    try {
      text = runGitText(["--version"]);
    } catch {
      text = "";
    }
  }
  const match = /version (\d{1,9})\.(\d{1,9})/.exec(text);
  const [wantMajor, wantMinor] = END_OF_OPTIONS_SINCE;
  const supported =
    match !== null &&
    (Number(match[1]) > wantMajor ||
      (Number(match[1]) === wantMajor && Number(match[2]) >= wantMinor));
  const result = supported ? ["--end-of-options"] : [];
  if (version === undefined) endOfOptionsCache = result;
  return result;
};

const assertSafeRef = (ref: string, gitPath: string): void => {
  // `HEAD:` names the root tree; loading it would silently read the
  // whole repository as an (empty) kubernetes directory.
  if (gitPath.trim() === "") {
    throw new DiffInputError(
      "model.sourceNotFound",
      `git ref "${ref}:" has no path — name the model file, e.g. ${ref || "HEAD"}:architecture.puml`,
      { ref, path: gitPath },
    );
  }
  if (ref.startsWith("-")) {
    throw new DiffInputError(
      "model.sourceNotFound",
      `git ref "${ref}" must not start with "-"`,
      { ref, path: gitPath },
    );
  }
};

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
    const type = runGitText(
      ["cat-file", "-t", ...endOfOptions(), `${ref}:${objectPath}`],
      cwd,
    ).trim();
    const [toplevel, prefix = ""] = runGitText(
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

interface TreeEntry {
  readonly oid: string;
  /** Root-relative, `/`-separated. */
  readonly path: string;
}

/**
 * Blobs at or under `repoPath` at `ref` — the file itself, or every file
 * of a directory. Symlinks and submodules are skipped: neither is a
 * model source. Paths are root-relative because git runs at the top.
 */
const listBlobs = (
  ref: string,
  repoPath: string,
  toplevel: string,
): TreeEntry[] => {
  const out = runGitText(
    ["ls-tree", "-r", "-z", ...endOfOptions(), ref, "--", repoPath],
    toplevel,
  );
  const entries: TreeEntry[] = [];
  for (const record of out.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, oid] = record.slice(0, tab).split(" ");
    if (type !== "blob" || mode === "120000") continue;
    entries.push({ oid, path: record.slice(tab + 1) });
  }
  return entries;
};

/**
 * Write `entries` under `mirrorRoot` straight from the object database
 * with one `cat-file --batch`: no checkout, so no smudge filters (Git
 * LFS), no eol conversion, no hooks — the bytes are the committed ones.
 */
const writeBlobs = (
  entries: readonly TreeEntry[],
  mirrorRoot: string,
  toplevel: string,
): void => {
  if (entries.length === 0) return;
  const out = runGit(
    ["cat-file", "--batch"],
    toplevel,
    `${entries.map((e) => e.oid).join("\n")}\n`,
  );
  let offset = 0;
  for (const entry of entries) {
    const headerEnd = out.indexOf("\n", offset);
    const size = Number(
      out.subarray(offset, headerEnd).toString("utf8").split(" ")[2],
    );
    const body = out.subarray(headerEnd + 1, headerEnd + 1 + size);
    offset = headerEnd + 1 + size + 1;
    const file = path.join(mirrorRoot, ...entry.path.split("/"));
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, body);
  }
};

/** Materialise `repoPath` (file or directory) at `ref`; false if absent. */
const materialize = (
  ref: string,
  repoPath: string,
  toplevel: string,
  mirrorRoot: string,
): boolean => {
  const entries = listBlobs(ref, repoPath, toplevel);
  writeBlobs(entries, mirrorRoot, toplevel);
  return entries.length > 0;
};

const isInside = (file: string, dir: string): boolean => {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** Mirror path → `/`-separated path relative to the repository root. */
const toRepoPath = (file: string, mirrorRoot: string): string =>
  path.relative(mirrorRoot, file).split(path.sep).join("/") || ".";

const escapeRegExp = (text: string): string =>
  text.replaceAll(/[$()*+.?[\\\]^{|}]/g, String.raw`\$&`);

/**
 * Absolute paths under `treeRoot` mentioned in `text`. Either separator
 * matches: loaders report Windows paths with `/` as often as with `\`
 * (and Windows paths ignore case).
 */
const SEPARATOR = String.raw`[\\/]`;

const pathPattern = (treeRoot: string): RegExp => {
  const root = treeRoot.split(/[\\/]/).map(escapeRegExp).join(SEPARATOR);
  return new RegExp(
    `${root}(?:${SEPARATOR}([^\\s"'\`()<>,;]*))?`,
    process.platform === "win32" ? "gi" : "g",
  );
};

/** Drop a trailing sentence period or `:line:col` from a matched path. */
const trimPathTail = (rest: string): { path: string; tail: string } => {
  const m = /((?::\d+)*\.?)$/.exec(rest);
  const tail = m?.[1] ?? "";
  return { path: rest.slice(0, rest.length - tail.length), tail };
};

/**
 * Everything the git-ref load needs to translate between the scratch
 * mirror and the repository: the mirror lives at
 * `<scratch>/tree/<repo dir name>/<repo-relative path>`.
 */
interface RefMirror {
  readonly ref: string;
  readonly toplevel: string;
  readonly treeRoot: string;
  readonly mirrorRoot: string;
}

/** Rewrite scratch paths in `text` to `<ref>:<repo path>`. */
const rewriteScratchPaths = (text: string, mirror: RefMirror): string =>
  text.replace(pathPattern(mirror.treeRoot), (_match, rest?: string) => {
    const { path: rel, tail } = trimPathTail(rest ?? "");
    const full = path.join(mirror.treeRoot, rel);
    const repoPath = path
      .relative(mirror.mirrorRoot, full)
      .split(path.sep)
      .join("/");
    return `${mirror.ref}:${repoPath || "."}${tail}`;
  });

const rewriteIssue = (issue: ModelIssue, mirror: RefMirror): ModelIssue =>
  "message" in issue && typeof issue.message === "string"
    ? { ...issue, message: rewriteScratchPaths(issue.message, mirror) }
    : issue;

/**
 * Shape of the loaders' `IncludeNotFoundError` (formats/_shared). Matched
 * structurally: the diff layer may not import format internals.
 */
interface IncludeMiss extends Error {
  readonly site: {
    readonly missingPath: string;
    readonly target: string;
    readonly includedFrom: string;
    readonly line: number;
  };
}

const isIncludeMiss = (error: unknown): error is IncludeMiss =>
  error instanceof Error &&
  error.name === "IncludeNotFoundError" &&
  typeof (error as Partial<IncludeMiss>).site?.missingPath === "string";

const isEnoent = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error &&
  (error as NodeJS.ErrnoException).code === "ENOENT" &&
  typeof (error as NodeJS.ErrnoException).path === "string";

/**
 * Paths the last load looked for and did not find: the target of a
 * thrown include / ENOENT error, plus any scratch path named in a loader
 * warning (compose `include:` and kustomize `resources:` report misses
 * as issues instead of throwing).
 */
const missingPaths = (
  error: unknown,
  issues: readonly ModelIssue[],
  mirror: RefMirror,
): string[] => {
  const found: string[] = [];
  if (isIncludeMiss(error)) found.push(error.site.missingPath);
  else if (isEnoent(error)) found.push(error.path as string);
  for (const issue of issues) {
    if (!("message" in issue) || typeof issue.message !== "string") continue;
    for (const m of issue.message.matchAll(pathPattern(mirror.treeRoot))) {
      found.push(path.join(mirror.treeRoot, trimPathTail(m[1] ?? "").path));
    }
  }
  return found.filter((p) => isInside(p, mirror.mirrorRoot) && !existsSync(p));
};

/** Upper bound on load → fetch-missing-include → reload rounds. */
const MAX_MATERIALIZE_ROUNDS = 1000;

/**
 * Load `<ref>:<path>` from a scratch mirror that holds only what the
 * load reads. The entry (one blob, or the blobs of a directory source)
 * is written first; each load that misses an include whose path exists
 * at the ref fetches it and reloads. A root-level source in a large
 * repository therefore costs a handful of blobs, not a checkout — and
 * `../` includes resolve anywhere inside the repository.
 */
const loadAtRef = async (
  format: { load: (p: string, o?: unknown) => Promise<LoadResultLike> },
  ref: string,
  object: GitObject,
  scratchDir: string,
  options: unknown,
  sourceLabel: string,
): Promise<LoadResultLike> => {
  const treeRoot = path.join(scratchDir, "tree");
  // Keep the repository's own directory name: loaders that derive a
  // workspace name from a directory (compose, kubernetes) then match
  // the working-tree side for a root-level source.
  const mirror: RefMirror = {
    ref,
    toplevel: object.toplevel,
    treeRoot,
    mirrorRoot: path.join(treeRoot, path.basename(object.toplevel)),
  };
  const entryPath =
    object.repoPath === "."
      ? mirror.mirrorRoot
      : path.join(mirror.mirrorRoot, ...object.repoPath.split("/"));
  try {
    materialize(ref, object.repoPath, object.toplevel, mirror.mirrorRoot);
  } catch (error) {
    throw new DiffInputError(
      "model.sourceNotFound",
      `git ref "${ref}:${object.repoPath}" could not be read (${errorMessage(error)})`,
      { ref, path: object.repoPath },
    );
  }
  if (object.type === "tree") mkdirSync(entryPath, { recursive: true });

  const tried = new Set<string>();
  for (let round = 1; ; round++) {
    let result: LoadResultLike | undefined;
    let failure: unknown;
    try {
      result = await format.load(entryPath, options);
    } catch (error) {
      if (error instanceof DiffInputError) throw error;
      failure = error;
    }
    const fetched = fetchMissing(
      missingPaths(failure, result?.issues ?? [], mirror),
      mirror,
      tried,
    );
    if (fetched && round >= MAX_MATERIALIZE_ROUNDS) {
      throw new DiffInputError(
        "model.parseError",
        `${sourceLabel}: gave up after resolving ${MAX_MATERIALIZE_ROUNDS} includes at ${ref}`,
        { path: sourceLabel },
      );
    }
    if (fetched) continue;
    if (!result) throw toLoadError(failure, mirror, sourceLabel);
    return {
      ...result,
      issues: result.issues.map((issue) => rewriteIssue(issue, mirror)),
    };
  }
};

/** Write each not-yet-tried missing path that exists at the ref. */
const fetchMissing = (
  missing: readonly string[],
  mirror: RefMirror,
  tried: Set<string>,
): boolean => {
  let fetched = false;
  for (const file of missing) {
    const repoPath = toRepoPath(file, mirror.mirrorRoot);
    if (tried.has(repoPath)) continue;
    tried.add(repoPath);
    if (materialize(mirror.ref, repoPath, mirror.toplevel, mirror.mirrorRoot)) {
      fetched = true;
    }
  }
  return fetched;
};

/** A load failure with scratch paths rewritten to `<ref>:<path>`. */
const toLoadError = (
  failure: unknown,
  mirror: RefMirror,
  sourceLabel: string,
): DiffInputError => {
  const { ref, mirrorRoot } = mirror;
  if (
    isIncludeMiss(failure) &&
    isInside(failure.site.includedFrom, mirrorRoot)
  ) {
    const from = `${ref}:${toRepoPath(failure.site.includedFrom, mirrorRoot)}`;
    if (!isInside(failure.site.missingPath, mirrorRoot)) {
      return new DiffInputError(
        "model.sourceNotFound",
        `${sourceLabel}: include "${failure.site.target}" in ${from}:${failure.site.line} points outside the repository`,
        { path: sourceLabel, includedFrom: from },
      );
    }
    const missing = `${ref}:${toRepoPath(failure.site.missingPath, mirrorRoot)}`;
    return new DiffInputError(
      "model.sourceNotFound",
      `${sourceLabel}: include "${failure.site.target}" in ${from}:${failure.site.line} not found: ${missing} does not exist at ${ref}`,
      { path: sourceLabel, includedFrom: from, missing },
    );
  }
  return new DiffInputError(
    "model.parseError",
    `${sourceLabel}: ${rewriteScratchPaths(errorMessage(failure), mirror)}`,
    { path: sourceLabel },
  );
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
  /**
   * CLI flag named in "pass a format" hints. Defaults to
   * `--<sideLabel>-format`, which matches `aact diff`; other commands
   * with a differently named flag pass their own.
   */
  readonly formatFlag?: string;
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
  formatFlag: string,
): InspectedInput => {
  if (arg === "-") {
    if (!formatOverride) {
      throw new DiffInputError(
        "format.unknown",
        `${sideLabel} reads from stdin — pass ${formatFlag} <fmt> to specify (${knownFormatNames().join(", ")})`,
      );
    }
    return {};
  }
  if (isGitRef(arg)) {
    const { ref, path: gitPath } = splitGitRef(arg);
    assertSafeRef(ref, gitPath);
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
  const formatFlag = input.formatFlag ?? `--${sideLabel}-format`;

  const { detected, gitObject } = inspectInput(
    arg,
    formatOverride,
    sideLabel,
    cwd,
    formatFlag,
  );
  const sourceLabel = arg === "-" ? `<stdin:${sideLabel}>` : arg;

  const formatHint = formatOverride ?? detected ?? input.fallbackFormat;
  if (!formatHint) {
    throw new DiffInputError(
      "format.unknown",
      `Could not infer format for ${sideLabel} "${arg}". Pass ${formatFlag} <fmt> (${knownFormatNames().join(", ")})`,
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
      ? // The real path: on Windows `tmpdir()` can be an 8.3 short name
        // (`RUNNER~1`) that loaders expand, and scratch paths in their
        // messages would no longer match.
        realpathSync.native(mkdtempSync(path.join(tmpdir(), "aact-diff-")))
      : undefined;

  try {
    if (scratchDir && gitObject) {
      const result = await loadAtRef(
        format,
        gitObject.ref,
        gitObject.object,
        scratchDir,
        options,
        sourceLabel,
      );
      return {
        model: result.model,
        issues: result.issues,
        side: { source: sourceLabel, format: formatHint },
      };
    }
    if (scratchDir) {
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
