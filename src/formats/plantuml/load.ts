import fs from "node:fs/promises";

import path from "pathe";

import type { ModelIssue } from "../../model";
import type { IncludeSite } from "../_shared/includeError";
import { IncludeNotFoundError, toIncludeError } from "../_shared/includeError";
import type { ExpandedSource, IncludePiece } from "../_shared/includeMap";
import {
  describeParseErrorAt,
  joinPieces,
  parseErrorPosition,
  remapIncludedLocations,
  sourceSpans,
} from "../_shared/includeMap";
import { SourceParseError } from "../_shared/sourceParseError";
import type { LoadResult, PlannedTexts } from "../types";
import type { ChevrotainParseError, PreParseIssue } from "./parser";
import { parseSource } from "./parser";
import { stripBlockComments } from "./parser/preParse";
import type { PreprocessResult } from "./preprocess";
import { preprocess } from "./preprocess";

const loaderWarning = (message: string, code: string): ModelIssue => ({
  kind: "loader-warning",
  source: "plantuml",
  code,
  message,
});

const HTTP_URL_RE = /^https?:\/\//iu;
const INCLUDE_DIRECTIVES = [
  "!include_once",
  "!include_many",
  "!includesub",
  "!include",
];

/**
 * Set key for include bookkeeping. Windows paths are case-insensitive,
 * so `Common.puml` and `common.puml` are one file there: keyed
 * verbatim, `!include_once` would inline it twice and a cycle through
 * differently-cased spellings would recurse until the stack overflows.
 */
const includeKey = (absPath: string): string =>
  process.platform === "win32" ? absPath.toLowerCase() : absPath;

interface IncludeDirective {
  readonly kind: "include" | "include_once" | "include_many" | "includesub";
  /** File part of the target. */
  readonly target: string;
  /** `!N` / `!ID` after the file (`parts.puml!1`) — a diagram block,
   *  or the `!startsub` name for `!includesub`. */
  readonly selector?: string;
}

const formatPlantumlParseErrors = (
  filepath: string,
  errors: readonly ChevrotainParseError[],
  source: ExpandedSource,
): string => {
  const summary = errors
    .slice(0, 5)
    .map((e) => `  ${describeParseErrorAt(filepath, source, e)} ${e.message}`)
    .join("\n");
  const more = errors.length > 5 ? `\n  ...and ${errors.length - 5} more.` : "";
  return `Failed to parse PlantUML ${filepath}:\n${summary}${more}`;
};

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

const localIncludeDirective = (line: string): IncludeDirective | undefined => {
  const trimmed = line.trimStart();
  if (trimmed.startsWith("!includeurl")) return undefined;

  const directive = INCLUDE_DIRECTIVES.find((d) => trimmed.startsWith(d));
  if (directive === undefined) return undefined;

  const raw = trimmed.slice(directive.length);
  if (raw.length === 0 || !/\s/u.test(raw[0])) return undefined;

  const value = raw.trim();
  let target =
    value.startsWith('"') || value.startsWith("'")
      ? stripQuoted(value)
      : (value.split(/\s+/u)[0] ?? "");
  if (
    target.length === 0 ||
    target.startsWith("<") ||
    HTTP_URL_RE.test(target) ||
    target.startsWith("$") ||
    target.startsWith("%")
  ) {
    return undefined;
  }
  let selector: string | undefined;
  const bang = target.lastIndexOf("!");
  if (bang > 0) {
    selector = target.slice(bang + 1);
    target = target.slice(0, bang);
  }
  const kind = directive.slice(1) as IncludeDirective["kind"];
  return { kind, target, selector };
};

/** URL of an `!include` / `!includeurl` line. */
const remoteIncludeTarget = (line: string): string | undefined =>
  /^\s*!include(?:url|_once|_many|sub)?\s+["']?(https?:\/\/[^\s"']+)/iu.exec(
    line,
  )?.[1];

/** The C4 stdlib and the icon packs: macros and sprites, no elements. */
const REMOTE_LIBRARY_RE =
  /\/C4(?:_[a-z]+)?\.puml(?:[?#!]|$)|C4-PlantUML|sprites|icons|Azure-PlantUML|plantuml-stdlib/iu;

const DEFINE_VALUE_RE = /^\s*!define\s+(\w+)\s+["']?([^\s"']+)["']?\s*$/u;
const VARIABLE_VALUE_RE =
  /^\s*!(?:(?:global|local)\s+)?(\$\w+)\s*\??=\s*["']?([^\s"']+)["']?\s*$/u;
/** Any other way to give a name a value. */
const ASSIGNMENTS_RE = [
  /^\s*!define\s+(\w+)/u,
  /^\s*!(?:(?:global|local)\s+)?(\$\w+)\s*[?+]?=/u,
];
const DEFINED_INCLUDE_RE = /^(\s*!include\w*\s+["']?)(\$?\w+)(?=\/|["']?\s*$)/u;
/** A path only the preprocessor could work out: `$file`, `%string(…)`. */
const COMPUTED_INCLUDE_RE = /^\s*!include\w*\s+["']?([$%].*)$/u;

/** Marks a name whose value depends on an `!if` or on a computation. */
const UNKNOWN = Symbol("unknown");
type PathBases = Map<string, string | typeof UNKNOWN>;

/** Remember what `line` gives a name an include path may start with. */
const recordBase = (
  line: string,
  isConditional: boolean,
  bases: PathBases,
): void => {
  const forgotten = /^\s*!undef(?:ine)?\s+(\$?\w+)/u.exec(line)?.[1];
  if (forgotten !== undefined && bases.has(forgotten)) {
    if (isConditional) bases.set(forgotten, UNKNOWN);
    else bases.delete(forgotten);
    return;
  }
  const name = ASSIGNMENTS_RE.map((re) => re.exec(line)?.[1]).find(Boolean);
  if (name === undefined) return;
  const known = bases.get(name);
  // `?=` keeps the value the variable already has.
  if (/^[^=]*\?=/u.test(line) && known !== undefined) return;
  const value = (DEFINE_VALUE_RE.exec(line) ??
    VARIABLE_VALUE_RE.exec(line))?.[2];
  const isCertain =
    value !== undefined &&
    !value.includes("$") &&
    !value.startsWith("%") &&
    (!isConditional || known === undefined || known === value);
  bases.set(name, isCertain ? value : UNKNOWN);
};

/**
 * `!define ICONS https://…` + `!include ICONS/user.puml` — the form the
 * C4-PlantUML and icon-pack docs recommend. Remembers the define and
 * substitutes it at the start of an include path; keeps `line` when it
 * is neither.
 */
const expandIncludeBase = (
  line: string,
  isConditional: boolean,
  bases: PathBases,
): { readonly line: string; readonly computed?: string } => {
  recordBase(line, isConditional, bases);
  let isUnknown = false;
  const expanded = line.replace(
    DEFINED_INCLUDE_RE,
    (whole, head: string, name: string) => {
      const value = bases.get(name);
      if (value === UNKNOWN) isUnknown = true;
      return typeof value === "string"
        ? head + value.replace(/\/$/u, "")
        : whole;
    },
  );
  const computed = isUnknown
    ? /^\s*!include\w*\s+["']?(.*)$/u.exec(line)
    : COMPUTED_INCLUDE_RE.exec(expanded);
  return { line: expanded, computed: computed?.[1].trim() };
};

const STARTUML_RE = /^[ \t]*@startuml\b/;
const ENDUML_RE = /^[ \t]*@enduml\b/;
const IF_OPEN_RE = /^[ \t]*!(?:if|ifdef|ifndef)\b/;
const ENDIF_RE = /^[ \t]*!endif\b/;

/** Index of the `@startuml` lines that open each diagram of a file. */
const diagramStarts = (lines: readonly string[]): number[] =>
  lines.flatMap((line, i) => (STARTUML_RE.test(line) ? [i] : []));

/**
 * Line indices of an included file that are inlined, as `keep` (the
 * line itself) or `blank` (a `@startuml` / `@enduml` / `!startsub`
 * wrapper: its text becomes spaces so it reaches no parser pass).
 *
 *   - `!includesub file!SUB` — the lines between `!startsub SUB` and
 *     `!endsub`, every such section in order.
 *   - `!include file!N` / `file!ID` — the N-th (0-based) diagram, or
 *     the one opened by `@startuml(id=ID)`.
 *   - `!include file` — the first diagram when the file has any,
 *     otherwise the whole file.
 *
 * Returns undefined when the selector names nothing in the file.
 */
const selectLines = (
  lines: readonly string[],
  include: IncludeDirective | undefined,
): LineAction[] | undefined => {
  if (include === undefined) return lines.map(() => "keep");
  if (include.kind === "includesub") {
    return subsectionLines(lines, include.selector ?? "");
  }
  return diagramLines(lines, include.selector);
};

type LineAction = "keep" | "blank" | "skip";

const subsectionLines = (
  lines: readonly string[],
  name: string,
): LineAction[] | undefined => {
  const plan: LineAction[] = lines.map(() => "skip");
  let inside = false;
  let found = false;
  for (const [i, line] of lines.entries()) {
    const start = /^[ \t]*!startsub[ \t]+(\S+)/.exec(line);
    if (start) {
      inside = start[1] === name;
      found ||= inside;
    } else if (/^[ \t]*!endsub\b/.test(line)) {
      inside = false;
    } else if (inside) {
      plan[i] = "keep";
    }
  }
  return found ? plan : undefined;
};

const STARTUML_ID_RE =
  /^[ \t]*@startuml[ \t]*\([ \t]*id[ \t]*=[ \t]*([^)\s]+)[ \t]*\)/;

const diagramLines = (
  lines: readonly string[],
  selector: string | undefined,
): LineAction[] | undefined => {
  const starts = diagramStarts(lines);
  if (starts.length === 0) {
    return selector === undefined ? lines.map(() => "keep") : undefined;
  }
  let first = starts[0];
  if (selector !== undefined) {
    const picked = /^\d+$/u.test(selector)
      ? starts[Number(selector)]
      : starts.find((i) => STARTUML_ID_RE.exec(lines[i])?.[1] === selector);
    if (picked === undefined) return undefined;
    first = picked;
  }
  const plan: LineAction[] = lines.map(() => "skip");
  plan[first] = "blank";
  for (let i = first + 1; i < lines.length; i++) {
    if (ENDUML_RE.test(lines[i])) {
      plan[i] = "blank";
      break;
    }
    plan[i] = "keep";
  }
  return plan;
};

/** Number of `!if` blocks open after `line`. */
const conditionalDepth = (depth: number, line: string): number => {
  if (IF_OPEN_RE.test(line)) return depth + 1;
  return ENDIF_RE.test(line) ? Math.max(0, depth - 1) : depth;
};

const statOrUndefined = async (
  p: string,
): Promise<Awaited<ReturnType<typeof fs.stat>> | undefined> => {
  try {
    return await fs.stat(p);
  } catch {
    return;
  }
};

const C4_STDLIB_FILE_RE = /^C4(?:_[A-Za-z]+)?\.puml$/u;

/** Expansion budget. Each `!include` inlines its file again, so files
 *  that include the next one twice grow the text exponentially; past
 *  this the load stops with an error instead of running for minutes. */
const MAX_INCLUDE_EXPANSIONS = 10_000;
const MAX_EXPANDED_CHARS = 64 * 1024 * 1024;

class IncludeCycleError extends Error {}

const readText = async (file: string, texts?: PlannedTexts): Promise<string> =>
  texts?.get(file) ?? fs.readFile(file, "utf8");

interface ExpandContext {
  readonly texts?: PlannedTexts;
  /** `!define` / `!$var` values an include path may start with. */
  readonly defines: PathBases;
  readonly stack: Set<string>;
  /** Includes inlined and characters read so far, against the budget. */
  expansions: number;
  chars: number;
  /** File system lookups by absolute path — a file included many times
   *  is stat-ed, resolved and read once. */
  readonly fsCache: Map<string, Promise<unknown>>;
  readonly includedOnce: Set<string>;
  /** Warnings for includes that could not be inlined but did not fail
   *  the load (inside a conditional, or a missing `!N` / `!SUB`). */
  readonly issues: ModelIssue[];
  /** Same, inside an `!if`: raised only when the branch is taken. Keyed
   *  by the blanked piece standing in for the include line. */
  readonly pending: Map<IncludePiece, readonly ModelIssue[]>;
  /** Targets that were not read: URLs and computed paths. */
  readonly unread: string[];
}

const cached = <T>(
  ctx: ExpandContext,
  key: string,
  load: () => Promise<T>,
): Promise<T> => {
  let hit = ctx.fsCache.get(key) as Promise<T> | undefined;
  if (hit === undefined) {
    hit = load();
    ctx.fsCache.set(key, hit);
  }
  return hit;
};

const realpathOf = (ctx: ExpandContext, p: string): Promise<string> =>
  cached(ctx, `realpath:${p}`, () => fs.realpath(p));

const remoteIncludeIssues = (url: string, at: string): readonly ModelIssue[] =>
  REMOTE_LIBRARY_RE.test(url)
    ? []
    : [
        loaderWarning(
          `!include "${url}" at ${at} was not loaded: aact does not fetch URLs. Elements declared there are missing from the model.`,
          "include-not-expanded",
        ),
      ];

const lineEnding = (line: string): string => {
  if (line.endsWith("\r\n")) return "\r\n";
  if (line.endsWith("\n")) return "\n";
  return "";
};

/** The piece with its text blanked, line break kept. */
const blankPiece = (piece: IncludePiece): IncludePiece => ({
  ...piece,
  text: piece.text.replaceAll(/[^\r\n]/gu, " "),
});

/**
 * What to report instead of failing when an include inside an `!if` could
 * not be inlined; `undefined` when the load has to stop.
 */
const skippedInclude = (
  error: unknown,
  site: IncludeSite,
): readonly ModelIssue[] | undefined => {
  // `!ifndef X_INCLUDED` around the whole file: the second visit would
  // find the guard set and add nothing.
  if (error instanceof IncludeCycleError) return [];
  // The file may be meant for another environment (`!ifdef LOCAL_DEV`).
  const mapped = toIncludeError(error, site, "PlantUML");
  if (!(mapped instanceof IncludeNotFoundError) || mapped.site !== site) {
    return undefined;
  }
  return [
    loaderWarning(
      `Included file not found: ${site.missingPath} (referenced as "${site.target}" inside an !if block at ${site.includedFrom}:${site.line}); it was skipped.`,
      "include-not-found",
    ),
  ];
};

const expandPlantumlIncludes = async (
  filepath: string,
  ctx: ExpandContext,
  include?: IncludeDirective,
): Promise<IncludePiece[]> => {
  const absPath = path.resolve(filepath);
  // Keyed by the real path, so a cycle through a symlink (`loop -> .`)
  // is caught instead of recursing until ELOOP.
  // A path that does not exist keeps its spelling: on a case-insensitive
  // platform `CASE.puml` may still close a cycle through `case.puml`, and
  // a real miss surfaces when the file is read.
  const key = includeKey(await realpathOf(ctx, absPath).catch(() => absPath));
  if (ctx.stack.has(key)) {
    throw new IncludeCycleError(`PlantUML include cycle detected: ${absPath}`);
  }

  ctx.stack.add(key);
  try {
    const raw = await cached(ctx, `read:${absPath}`, () =>
      readText(absPath, ctx.texts),
    );
    ctx.chars += raw.length;
    if (ctx.chars > MAX_EXPANDED_CHARS) {
      throw new Error(
        `PlantUML !include expansion exceeds ${MAX_EXPANDED_CHARS / 1024 / 1024} MiB of text (at ${absPath}) — a file is probably included repeatedly; use !include_once.`,
      );
    }
    const lines = raw.split(/(?<=\n)/u);
    // Directives are read from a copy with block comments blanked —
    // same length, same line breaks — so a commented-out `!include`
    // is never resolved.
    const masked = stripBlockComments(raw)
      .split(/(?<=\n)/u)
      .map((l) => l.slice(0, l.length - lineEnding(l).length));
    const plan = selectLines(masked, include);
    if (plan === undefined) {
      const what = include?.kind === "includesub" ? "!startsub" : "diagram";
      ctx.issues.push(
        loaderWarning(
          `!${include?.kind} "${include?.target}!${include?.selector}" names no ${what} in ${absPath}; nothing was included.`,
          "include-not-expanded",
        ),
      );
      return [];
    }
    const out: IncludePiece[] = [];
    let conditionals = 0;
    let lineOffset = 0;
    for (const [index, line] of lines.entries()) {
      const piece: IncludePiece = {
        text: line,
        file: absPath,
        offset: lineOffset,
        line: index + 1,
      };
      lineOffset += line.length;
      const action = plan[index];
      if (action === "skip") continue;
      if (action === "blank") {
        out.push(blankPiece(piece));
        continue;
      }
      const newline = lineEnding(line);
      const content = masked[index];

      conditionals = conditionalDepth(conditionals, content);
      const skipLine = (issues: readonly ModelIssue[]): void => {
        const blanked = blankPiece(piece);
        out.push(blanked);
        if (conditionals > 0) ctx.pending.set(blanked, issues);
        else ctx.issues.push(...issues);
      };

      const { line: includeLine, computed } = expandIncludeBase(
        content,
        conditionals > 0,
        ctx.defines,
      );
      const remote = remoteIncludeTarget(includeLine);
      if (remote !== undefined) {
        ctx.unread.push(remote);
        skipLine(remoteIncludeIssues(remote, `${absPath}:${index + 1}`));
        continue;
      }

      if (computed !== undefined) {
        ctx.unread.push(computed);
        const blanked = blankPiece(piece);
        out.push(blanked);
        if (!REMOTE_LIBRARY_RE.test(computed)) {
          ctx.pending.set(blanked, [
            loaderWarning(
              `!include ${computed} at ${absPath}:${index + 1} was not loaded: aact does not compute include paths. Write the path out; elements declared there are missing from the model.`,
              "include-not-expanded",
            ),
          ]);
        }
        continue;
      }

      const directive = localIncludeDirective(includeLine);
      if (directive === undefined) {
        out.push(piece);
        continue;
      }

      const includePath = path.resolve(path.dirname(absPath), directive.target);
      const site = {
        missingPath: includePath,
        target: directive.target,
        includedFrom: absPath,
        line: index + 1,
        column: content.length - content.trimStart().length + 1,
      };
      const where = `"${directive.target}" (included from ${absPath}:${site.line}:${site.column})`;
      // A directory fails with a bare EISDIR and a FIFO blocks the read
      // forever: only regular files are read.
      const stat = await cached(ctx, `stat:${includePath}`, () =>
        statOrUndefined(includePath),
      );
      if (stat !== undefined && !stat.isFile()) {
        throw new Error(
          `PlantUML !include target is not a regular file: ${includePath}, ${where}.`,
        );
      }
      if (++ctx.expansions > MAX_INCLUDE_EXPANSIONS) {
        throw new Error(
          `PlantUML !include expansion exceeds ${MAX_INCLUDE_EXPANSIONS} included files at ${where} — a file is probably included repeatedly; use !include_once.`,
        );
      }
      const includeOnceKey = includeKey(
        await realpathOf(ctx, includePath).catch(() => includePath),
      );
      if (
        directive.kind === "include_once" &&
        ctx.includedOnce.has(includeOnceKey)
      ) {
        if (newline) out.push({ text: newline });
        continue;
      }
      // Inside an `!if` the branch may not be taken; the next one still
      // has to bring the file in.
      if (directive.kind === "include_once" && conditionals === 0)
        ctx.includedOnce.add(includeOnceKey);

      let expanded: IncludePiece[];
      try {
        expanded = await expandPlantumlIncludes(includePath, ctx, directive);
      } catch (error) {
        const issues =
          conditionals > 0 ? skippedInclude(error, site) : undefined;
        // A missing include must name the include, not the entry point
        // the CLI happened to be pointed at.
        if (issues === undefined) throw toIncludeError(error, site, "PlantUML");
        skipLine(issues);
        continue;
      }
      for (const included of expanded) out.push(included);
      if (newline && !(expanded.at(-1)?.text.endsWith("\n") ?? false)) {
        out.push({ text: newline });
      }
    }
    return out;
  } finally {
    ctx.stack.delete(key);
  }
};

/**
 * Preprocessor notes (`!procedure` body not expanded, `!if` branch
 * ignored) raised inside included files. A vendored C4-PlantUML stdlib
 * defines hundreds of procedures, so per-body notes would bury the
 * user's own: notes from the stdlib files are dropped, those from
 * other included files fold into one note per file.
 */
const foldIncludedPreprocessorIssues = (
  issues: readonly PreParseIssue[],
  entry: string,
  expanded: ExpandedSource,
): ModelIssue[] => {
  const out: ModelIssue[] = [];
  const perFile = new Map<string, number>();
  for (const issue of issues) {
    const file =
      issue.category === "preprocessor" && expanded.hasIncludes
        ? remapIncludedLocations(issue.range, expanded)?.file
        : undefined;
    if (file === undefined || file === entry) {
      out.push(loaderWarning(issue.message, "preparse-info"));
      continue;
    }
    if (C4_STDLIB_FILE_RE.test(path.basename(file))) continue;
    perFile.set(file, (perFile.get(file) ?? 0) + 1);
  }
  for (const [file, count] of perFile) {
    out.push(
      loaderWarning(
        `${count} preprocessor block(s) in included ${file} (\`!procedure\` bodies, \`!if\` branches, loops, macro calls) were not expanded.`,
        "preparse-info",
      ),
    );
  }
  return out;
};

/** Warnings for the skipped includes whose `!if` branch was taken. */
const pendingIssues = (
  ctx: ExpandContext,
  included: ExpandedSource,
  run: PreprocessResult,
): ModelIssue[] =>
  included.pieces.flatMap((piece) =>
    run.reached(piece.at) ? (ctx.pending.get(piece.origin) ?? []) : [],
  );

/**
 * Load a `.puml` file via the chevrotain C4-PlantUML parser. The
 * parser does the heavy lifting (preParse → tokenise → CST → AST →
 * Model) so this function is a thin file-I/O wrapper.
 *
 * The full `parseSource` result also exposes `parseErrors` and
 * `preParseIssues`, but `LoadResult` is intentionally narrow (model +
 * issues) so users-as-library code can consume any format
 * uniformly. Lex / parse errors degrade the Model — for example, a
 * relation with an unresolvable source surfaces as a
 * `dangling-relation` issue via `validateModel`.
 */
export const load = async (
  filePath: string,
  _options?: unknown,
  texts?: PlannedTexts,
): Promise<LoadResult> => {
  const filepath = path.resolve(filePath);
  const entryStat = await fs.stat(filepath);
  if (!entryStat.isFile()) {
    throw new Error(`Not a regular file: ${filepath}`);
  }
  const ctx: ExpandContext = {
    texts,
    stack: new Set(),
    expansions: 0,
    chars: 0,
    fsCache: new Map(),
    includedOnce: new Set(),
    defines: new Map(),
    issues: [],
    pending: new Map(),
    unread: [],
  };
  const included = joinPieces(
    filepath,
    await expandPlantumlIncludes(filepath, ctx),
  );
  const run = preprocess(included, filepath, ctx.unread);
  const expanded = run.source;
  const result = parseSource(expanded.text, filepath, run.unexpanded);
  if (result.parseErrors.length > 0) {
    throw new SourceParseError(
      formatPlantumlParseErrors(filepath, result.parseErrors, expanded),
      parseErrorPosition(filepath, expanded, result.parseErrors[0]),
    );
  }
  const loaded: LoadResult = remapIncludedLocations(
    {
      model: result.model,
      issues: [
        ...ctx.issues,
        ...pendingIssues(ctx, included, run),
        ...result.issues,
        ...foldIncludedPreprocessorIssues(run.issues, filepath, included),
        ...foldIncludedPreprocessorIssues(
          result.preParseIssues,
          filepath,
          expanded,
        ),
      ],
    },
    expanded,
  );
  return { ...loaded, sources: sourceSpans(included) };
};
