import { readFileSync } from "node:fs";

import consola from "consola";
import { box } from "consola/utils";
import path from "pathe";

import type { AactConfig } from "../../config";
import { loadFormat } from "../../formats/registry";
import type {
  FixCapability,
  FormatSyntax,
  LoadResult,
} from "../../formats/types";
import { canFix } from "../../formats/types";
import type { Model, ModelIssue, Relation, SourceLocation } from "../../model";
import { formatLocation } from "../../model";
import type { EditGroupRejection } from "../../rules/lib/applyEdits";
import {
  applyEdits,
  editLocation,
  selectEditGroups,
} from "../../rules/lib/applyEdits";
import { createPlannedRelations } from "../../rules/lib/boundaryUtils";
import { createReadingOrder } from "../../rules/lib/sourceOrder";
import type {
  FixResult,
  OtherRuleOptions,
  RelatedLocation,
  RuleDefinition,
  SourceEdit,
  Violation,
} from "../../rules/types";
import {
  assertUnchanged,
  readSourceText,
  withInterruptRestore,
  writeFileAtomic,
} from "../fixFiles";
import { issueToDiagnostic, loadModel } from "../loadModel";
import type { Diagnostic, ExitCode, Renderer, RuleMetadata } from "../output";
import { colors } from "../output/colors";
import {
  formatDisplayPath,
  formatLocationDisplay,
  linkSourceLocation,
} from "../output/hyperlinks";
import { ToolError } from "../output/toolError";
import {
  assertNoUnknownRules,
  buildEffectiveRules,
  buildRuleCatalogue,
  isBuiltinRule,
  isRuleEnabled,
} from "../ruleResolution";
import type { ExecuteResult } from "../run";
import { cliCommandWithConfig } from "../run";
import { configArg, jsonArg, sarifArg } from "../sharedArgs";
import { sourceArg } from "../sourceArg";
import type { PinnedRelations } from "../withholdFixes";
import {
  findPinnedRelations,
  locationKey,
  warnAboutPinned,
  withoutPinnedEdits,
} from "../withholdFixes";
import { checkSarifAdapter } from "./checkSarif";

// -----------------------------------------------------------------------------
// Public data shape (envelope.data for `aact check`)
// -----------------------------------------------------------------------------

export interface CheckViolation {
  readonly ruleId: string;
  /** Name of the offending node — points into `model.elements` or
   *  `model.boundaries` depending on `targetKind`. */
  readonly target: string;
  readonly targetKind: "element" | "boundary";
  readonly message: string;
  /**
   * Severity level — same JSON vocabulary as `Diagnostic.severity`. Reserved
   * as a three-value union at v3.0.0 so per-rule / configurable severity can
   * land later without a `schemaVersion` bump; today every rule emits
   * `"error"`. SARIF maps `info` → `note`, GitHub annotations `info` →
   * `notice` at the boundary.
   */
  readonly severity: "error" | "warning" | "info";
  /**
   * Optional location of the offending construct in source. Populated
   * either from `Violation.sourceLocation` if the rule set it
   * explicitly, or by looking up
   * `model.elements[v.target].sourceLocation` as fallback. Carried
   * in the JSON envelope for agents; text mode wraps it in a
   * per-terminal OSC 8 hyperlink via `linkSourceLocation` so the
   * file:line:col anchor is Cmd-clickable in VSCode / Cursor /
   * Zed / Ghostty / iTerm2 / WezTerm / Kitty.
   */
  readonly sourceLocation?: SourceLocation;
  /**
   * Secondary anchors that give context for the primary
   * `sourceLocation`. For `dbPerService` the primary anchor is the
   * DB declaration ("this DB has too many owners") and
   * `relatedLocations` lists each accessor edge so the consumer
   * sees *who* the owners are without re-reading the source.
   * Maps to SARIF v2.1.0 `result.relatedLocations[]`; rendered in
   * text mode as indented `↳ <message>: <path>:<line>:<col>` rows.
   */
  readonly relatedLocations?: readonly RelatedLocation[];
}

export interface CheckSummary {
  /** Rules that produced at least one violation. */
  readonly failed: number;
  /** Rules that produced no violations. `passed + failed` = rules evaluated. */
  readonly passed: number;
  /** Total violations across all failed rules — findings, not rules. */
  readonly violations: number;
}

export interface CheckFixesApplied {
  readonly count: number;
  readonly remaining: number;
  /**
   * Pre-fix violations that are gone after the fix (matched by rule +
   * target, counted per violation).
   */
  readonly resolved: number;
  /**
   * Post-fix violations that did not exist before — what the fix itself
   * caused. Counted per violation: a node the fix leaves with two new
   * findings of one rule counts as two. Non-zero means `--fix` traded one problem for another; a
   * plain `before − remaining` would hide it.
   */
  readonly introduced: number;
  /** Absolute path that received the fixes — always `config.source.path`. */
  readonly writePath: string;
  /**
   * Every file the fixes rewrote, absolute. Usually just `writePath`; with
   * `!include`, edits land in the file that declares the element.
   */
  readonly writtenPaths?: readonly string[];
  /**
   * Fixes from `suggestedFixes` that were not applied, by index. A fix
   * is applied whole or not at all: when one of its edits overlaps an
   * edit of a fix applied before it, every edit of it is dropped (and a
   * `fix.editConflict` diagnostic names both). Omitted when every fix
   * landed.
   */
  readonly skipped?: readonly CheckSkippedFix[];
  /**
   * How many more fixes another `--fix` run would apply to the source as
   * it is now. `0` means what remains has to be fixed by hand.
   */
  readonly fixableOnRerun?: number;
  /**
   * Pre-fix snapshot for audit. In `--fix` mode `data.violations` and
   * `data.summary` reflect the **post-fix** state (so exitCode and
   * data agree); `before` carries what the command saw before any
   * edits landed.
   */
  readonly before: {
    readonly violations: readonly CheckViolation[];
    readonly summary: CheckSummary;
  };
}

export interface CheckSkippedFix {
  /** Index into `suggestedFixes`. */
  readonly index: number;
  readonly ruleId: string;
  readonly description: string;
  /**
   * Whether another `--fix` run would apply it to the source as it is now.
   * Omitted when the next run plans something else in its place.
   */
  readonly fixableOnRerun?: boolean;
}

/** What `--fix` would do about one violation. */
export type CheckPlannedOutcome =
  | { readonly outcome: "resolved" | "unchanged" }
  /** It stays, with another message: a shared database loses an accessor. */
  | { readonly outcome: "changed"; readonly message: string };

/**
 * What `--fix` would lead to: the plan applied in memory, loaded and
 * checked again. Absent when there is nothing to apply, or when the format
 * can't load a text that is not on disk.
 */
export interface CheckFixPlan {
  /** `--fix` would keep its changes, or put every file back (a
   *  `fix.rolledBack` diagnostic says why). */
  readonly result: "applied" | "rolledBack";
  /** Per entry of `violations` (same index). */
  readonly violations: readonly CheckPlannedOutcome[];
  /** Violations the fixes themselves would cause, without a location: the
   *  text they are in doesn't exist yet. */
  readonly introduced: readonly CheckViolation[];
  /** Entries of `suggestedFixes` that would not be applied, by index: they
   *  overlap another one. Omitted when every fix would land. */
  readonly skipped?: readonly number[];
}

export type CheckMode = "check" | "dry-run" | "fix";

// Rule metadata in `check --json` envelopes uses the shared
// `RuleMetadata` shape (src/cli/output/types.ts) — the same shape as
// `aact rule list`, so consumers join `violations[].ruleId` to
// `rules[].ruleId` on one key without a second `rule list` call.

export interface CheckData {
  readonly mode: CheckMode;
  readonly violations: readonly CheckViolation[];
  readonly suggestedFixes: readonly FixResult[];
  readonly summary: CheckSummary;
  readonly rules: readonly RuleMetadata[];
  /**
   * Rules whose byte-identical fix edits were absorbed by another
   * rule's kept edit during dedup, keyed by the rule that retained the
   * edit. Surfaces in both `--dry-run` (so "resolved together" is
   * visible at plan time) and `--fix` (so renderer credits every rule
   * the landed edit resolved). Omitted when no dedupe happened.
   */
  readonly mergedFixes?: Readonly<Record<string, readonly string[]>>;
  /**
   * Per entry of `suggestedFixes` (same index): the other rules whose
   * byte-identical edits that fix absorbed — what it resolves besides
   * its own rule. `mergedFixes` aggregates the same by rule. Omitted
   * when no dedupe happened.
   */
  readonly alsoResolves?: readonly (readonly string[])[];
  readonly fixesApplied?: CheckFixesApplied;
  /** `--dry-run` only. */
  readonly fixPlan?: CheckFixPlan;
}

// -----------------------------------------------------------------------------
// Internal rule plumbing (kept pure: no consola, no console.log)
// -----------------------------------------------------------------------------

interface RuleResult {
  readonly name: string;
  readonly violations: readonly Violation[];
}

/**
 * The options a rule's hooks get: its config value when that is a plain
 * object (`{ … }`), otherwise `undefined` — `true`, `null` and arrays are
 * not options.
 */
const ruleOptions = (
  rules: AactConfig["rules"],
  ruleName: string,
): Record<string, unknown> | undefined => {
  const value: unknown = rules?.[ruleName];
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
};

/** Options of the enabled rules that a fix of another rule has to respect. */
const otherRuleOptions = (rules: AactConfig["rules"]): OtherRuleOptions => ({
  acyclic: ruleOptions(rules, "acyclic"),
  acl: ruleOptions(rules, "acl"),
});

/** The error kind for a rule's broken contract: aact's bug or the config's. */
const ruleErrorKind = (rule: RuleDefinition) =>
  isBuiltinRule(rule.name) ? "internal.unexpected" : "config.invalidCustomRule";

/**
 * Run one of a rule's hooks so that a throw names the rule. A built-in
 * rule throwing is an aact bug; a custom rule throwing is the config's.
 * Either way it stays a tool error (exit 2).
 */
const callRule = <T>(
  rule: RuleDefinition,
  hook: "check" | "fix",
  run: () => T,
): T => {
  try {
    return run();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new ToolError(
      ruleErrorKind(rule),
      `Rule "${rule.name}" threw in ${hook}(): ${reason}`,
      { rule: rule.name, hook },
    );
  }
};

/** Whether a hook returned a promise (an `async` check / fix). */
const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  (typeof value === "object" || typeof value === "function") &&
  value !== null &&
  typeof (value as { then?: unknown }).then === "function";

/** Refuse an `async` hook: its result would only exist after aact moved on. */
const assertSynchronous = (
  rule: RuleDefinition,
  hook: "check" | "fix",
  value: unknown,
): void => {
  if (!isThenable(value)) return;
  // Don't let a rejection surface later as an unhandled one.
  Promise.resolve(value).catch(() => {});
  throw new ToolError(
    ruleErrorKind(rule),
    `Rule "${rule.name}" returned a Promise from ${hook}() — ${hook}() must be synchronous`,
    { rule: rule.name, hook },
  );
};

/**
 * Minimal shape check on what a rule returned — enough that the renderer
 * and the envelope never print `undefined:`. Catches v2-style custom rules
 * (`{ container, message }`) with a message that names the rule.
 */
const validateViolations = (
  rule: RuleDefinition,
  violations: unknown,
): readonly Violation[] => {
  const fail = (detail: string): never => {
    throw new ToolError(
      ruleErrorKind(rule),
      `Rule "${rule.name}" returned ${detail} — check() must return an array of { target: string, targetKind: "element" | "boundary", message: string }`,
      { rule: rule.name },
    );
  };
  assertSynchronous(rule, "check", violations);
  if (!Array.isArray(violations)) return fail("a non-array");
  for (const [i, v] of (violations as unknown[]).entries()) {
    const record =
      typeof v === "object" && v !== null
        ? (v as Record<string, unknown>)
        : undefined;
    if (
      typeof record?.target !== "string" ||
      typeof record.message !== "string" ||
      (record.targetKind !== "element" && record.targetKind !== "boundary")
    ) {
      const keys = record ? Object.keys(record).join(", ") : typeof v;
      fail(`an invalid violation at index ${i} (got: ${keys || "{}"})`);
    }
  }
  return violations as readonly Violation[];
};

const EDIT_KINDS = new Set([
  "replace",
  "remove",
  "insert-after",
  "insert-before",
]);

const isLocation = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false;
  const loc = value as Record<string, unknown>;
  const offset = (pos: unknown): boolean =>
    typeof pos === "object" &&
    pos !== null &&
    Number.isSafeInteger((pos as Record<string, unknown>).offset);
  return typeof loc.file === "string" && offset(loc.start) && offset(loc.end);
};

/** What is wrong with `edit`, or `undefined` when it is a valid SourceEdit. */
const editProblem = (edit: unknown): string | undefined => {
  if (typeof edit !== "object" || edit === null) return "not an object";
  const e = edit as Record<string, unknown>;
  if (typeof e.kind !== "string" || !EDIT_KINDS.has(e.kind))
    return `unknown kind ${JSON.stringify(e.kind)}`;
  const insert = e.kind === "insert-after" || e.kind === "insert-before";
  if (!isLocation(insert ? e.anchor : e.range))
    return `no valid ${insert ? "anchor" : "range"} location`;
  if (e.kind !== "remove" && typeof e.content !== "string")
    return "no string content";
  return undefined;
};

/**
 * Shape check on what `fix()` returned, in the spirit of
 * `validateViolations`: a broken custom fix names its rule instead of
 * crashing the pipeline with an anonymous internal error.
 */
const validateFixResults = (
  rule: RuleDefinition,
  fixes: unknown,
): readonly FixResult[] => {
  const fail = (detail: string): never => {
    throw new ToolError(
      ruleErrorKind(rule),
      `Rule "${rule.name}" returned ${detail} — fix() must return an array of { ruleId: "${rule.name}", description: string, edits: SourceEdit[] }`,
      { rule: rule.name, hook: "fix" },
    );
  };
  assertSynchronous(rule, "fix", fixes);
  if (!Array.isArray(fixes)) return fail("a non-array");
  for (const [i, f] of (fixes as unknown[]).entries()) {
    const record =
      typeof f === "object" && f !== null
        ? (f as Record<string, unknown>)
        : undefined;
    if (!record) fail(`a non-object fix at index ${i}`);
    else if (record.ruleId !== rule.name)
      fail(`a fix at index ${i} with ruleId ${JSON.stringify(record.ruleId)}`);
    else if (typeof record.description !== "string")
      fail(`a fix at index ${i} without a string description`);
    else if (Array.isArray(record.edits)) {
      for (const [j, edit] of (record.edits as unknown[]).entries()) {
        const problem = editProblem(edit);
        if (problem) fail(`an invalid edit ${i}.${j} (${problem})`);
      }
    } else {
      fail(`a fix at index ${i} without an edits array`);
    }
  }
  return fixes as readonly FixResult[];
};

const runRules = (
  model: Model,
  rules: AactConfig["rules"],
  effective: readonly RuleDefinition[],
): RuleResult[] => {
  const results: RuleResult[] = [];
  for (const rule of effective) {
    if (!isRuleEnabled(rules, rule.name, isBuiltinRule(rule.name))) {
      continue;
    }
    const options = ruleOptions(rules, rule.name);
    const violations = callRule(rule, "check", () =>
      validateViolations(rule, rule.check(model, options)),
    );
    results.push({ name: rule.name, violations });
  }
  return results;
};

interface FixCapabilityResolution {
  readonly capability: FixCapability | null;
  readonly diagnostic?: Diagnostic;
}

const resolveFixCapability = async (
  config: AactConfig,
): Promise<FixCapabilityResolution> => {
  const format = await loadFormat(config.source.type);
  if (!canFix(format)) {
    return {
      capability: null,
      diagnostic: {
        kind: "format.unsupportedFix",
        message: `Format "${format.name}" doesn't support --fix`,
        severity: "warning",
        context: { format: format.name },
      },
    };
  }
  // Structurizr range-edit semantics выровнены только с DSL.
  // JSON-source это read-only: loader парсит, но --fix приведёт к
  // drift между JSON и DSL (после write DSL обновлён, JSON отстал).
  // V3 model: DSL — authoring surface, JSON — generated artifact.
  // Решение: refuse --fix на JSON; пользователь переключает
  // source.path на .dsl файл (auto-detect type=structurizr) и --fix
  // пишет обратно в тот же файл.
  if (
    config.source.type === "structurizr" &&
    config.source.path.toLowerCase().endsWith(".json")
  ) {
    return {
      capability: null,
      diagnostic: {
        kind: "format.unsupportedFix",
        message:
          "Cannot --fix a Structurizr JSON workspace: JSON is a read-only artifact. Switch source.path to your .dsl file (auto-detects as structurizr), then regenerate JSON via `structurizr-cli export` after editing if you need to keep the JSON copy in sync.",
        severity: "warning",
      },
    };
  }
  return { capability: format.fix };
};

/** A fix as its rule returned it, and the indexes of `fixes` that hold it. */
interface PlannedFix {
  readonly fix: FixResult;
  readonly parts: readonly number[];
}

interface GeneratedFixes {
  /** Every fix, also one whose edits are all part of others. */
  readonly planned: readonly PlannedFix[];
  readonly fixes: readonly FixResult[];
  /**
   * Rules whose byte-identical fix edits were absorbed by another
   * rule's kept edit, keyed by the rule that retained the edit.
   * Empty when no dedupe happened. Used to render
   * "also resolves: <rule>" annotations so the user sees both
   * concerns were addressed by the single edit.
   */
  readonly mergedRules: Readonly<Record<string, readonly string[]>>;
  /** Per fix: other rules whose identical edits it absorbed. */
  readonly alsoResolves: readonly (readonly string[])[];
  /**
   * Per fix: earlier fixes it shares deduplicated edits with — it is only
   * complete if they land too.
   */
  readonly requires: readonly (readonly number[])[];
}

const isGenerated = (node: { sourceLocation?: SourceLocation }): boolean =>
  node.sourceLocation?.generated === true;

const withoutLocation = <T extends { sourceLocation?: SourceLocation }>(
  node: T,
): T => (isGenerated(node) ? { ...node, sourceLocation: undefined } : node);

/** Without a prototype, as in `buildModel`: an element may be called
 *  `constructor`. */
const byName = <T>(entries: [string, T][]): Record<string, T> =>
  Object.assign(
    Object.create(null) as Record<string, T>,
    Object.fromEntries(entries),
  );

/**
 * The model as `fix()` sees it: what a macro or a loop produced has no
 * location, so rules treat it like any node they cannot edit. Its range
 * is the macro call, and an edit there would change every element the
 * macro declares. The same goes for relations that must stay as they are.
 */
const withoutLockedLocations = (
  model: Model,
  pinned: PinnedRelations,
): Model => {
  const isLocked = (node: { sourceLocation?: SourceLocation }): boolean =>
    isGenerated(node) ||
    (pinned.size > 0 &&
      node.sourceLocation !== undefined &&
      pinned.has(locationKey(node.sourceLocation)));
  const elements = Object.values(model.elements);
  const boundaries = Object.values(model.boundaries);
  if (
    pinned.size === 0 &&
    ![...elements, ...boundaries].some(
      (e) => isGenerated(e) || e.relations?.some((r) => isGenerated(r)),
    )
  ) {
    return model;
  }
  const relation = (r: Relation): Relation =>
    isLocked(r) ? { ...r, sourceLocation: undefined } : r;
  return {
    ...model,
    elements: byName(
      elements.map((e) => [
        e.name,
        { ...withoutLocation(e), relations: e.relations.map(relation) },
      ]),
    ),
    boundaries: byName(
      boundaries.map((b) => [
        b.name,
        {
          ...withoutLocation(b),
          ...(b.relations ? { relations: b.relations.map(relation) } : {}),
        },
      ]),
    ),
  };
};

const generateFixes = (
  model: Model,
  results: readonly RuleResult[],
  rules: AactConfig["rules"],
  syntax: FormatSyntax,
  effective: readonly RuleDefinition[],
  sourcePath: string,
  { sources, selectedRelations }: Omit<LoadResult, "model" | "issues">,
  snapshot?: ReadonlyMap<string, string>,
): GeneratedFixes => {
  const ruleByName = new Map(effective.map((r) => [r.name, r]));
  const fixes: FixResult[] = [];
  // One per run, shared by every rule: redirects planned by one fix are
  // visible to the next, so together they can't close a cycle.
  const plannedRelations = createPlannedRelations();
  const plannedRemovals = createPlannedRelations();
  // Fixes that edit part of a declaration in place need the source text.
  const texts = new Map<string, string | undefined>();
  const readSource = (file: string): string | undefined => {
    // Under --fix, the text the model was loaded from — the one the
    // edits will be spliced into.
    const snapshotted = snapshot?.get(path.resolve(file));
    if (snapshotted !== undefined) return snapshotted;
    if (!texts.has(file)) {
      try {
        texts.set(file, readFileSync(file, "utf8"));
      } catch {
        texts.set(file, undefined);
      }
    }
    return texts.get(file);
  };
  const files = [
    sourcePath,
    ...(snapshot?.keys() ?? []),
    ...(sources ?? []).map((span) => span.file),
    ...modelFiles(model),
  ].map((file) => path.resolve(file));
  const pinned = findPinnedRelations(
    model,
    syntax,
    [...new Set(files)],
    readSource,
    sources,
    selectedRelations,
  );
  const editable = withoutLockedLocations(model, pinned);
  let declared: ReadonlySet<string> | undefined;
  const declaredNames = (): ReadonlySet<string> => {
    declared ??= new Set(
      [...new Set(files)].flatMap((file) => [
        ...(syntax.identifiersDeclared?.(readSource(file) ?? "") ?? []),
      ]),
    );
    return declared;
  };
  const readingOrder = sources && createReadingOrder(sources);
  for (const result of results) {
    if (result.violations.length === 0) continue;
    const ruleDef = ruleByName.get(result.name);
    if (!ruleDef?.fix) continue;
    const options = ruleOptions(rules, ruleDef.name);
    warnAboutPinned(ruleDef.name, result.violations, model, pinned);
    fixes.push(
      ...callRule(ruleDef, "fix", () =>
        validateFixResults(
          ruleDef,
          ruleDef.fix?.({
            model: editable,
            violations: result.violations,
            syntax,
            options,
            plannedRelations,
            plannedRemovals,
            readSource,
            readingOrder,
            declaredNames,
            otherRules: otherRuleOptions(rules),
          }),
        ),
      ),
    );
  }
  return deduplicateIdenticalFixEdits(
    withoutPinnedEdits(
      fixes.filter((fix) =>
        fix.edits.every((edit) => !editLocation(edit).generated),
      ),
      pinned,
    ),
  );
};

const sourceLocationKey = (loc: SourceLocation): string =>
  `${loc.file}:${loc.start.offset}:${loc.end.offset}`;

const editIdentity = (edit: SourceEdit): string => {
  switch (edit.kind) {
    case "replace": {
      return `${edit.kind}:${sourceLocationKey(edit.range)}:${edit.content}`;
    }
    case "remove": {
      return `${edit.kind}:${sourceLocationKey(edit.range)}`;
    }
    case "insert-after":
    case "insert-before": {
      return `${edit.kind}:${sourceLocationKey(edit.anchor)}:${edit.content}`;
    }
  }
};

/**
 * Multiple rules can discover the same safe rewrite from different
 * angles. The starter architecture is the canonical case: `crud` and
 * `dbPerService` both redirect `orders -> orders_db` through the
 * existing `orders_repo`. Keep the first occurrence and drop later
 * byte-identical edits before rendering/applying fixes; genuinely
 * different overlapping edits are still left for `applyEdits` to
 * report as conflicts. The map of subsumed rules per kept rule travels
 * alongside so the renderer can credit every rule the single edit
 * resolves.
 */
const deduplicateIdenticalFixEdits = (
  fixes: readonly FixResult[],
): GeneratedFixes => {
  // Edit identity → index (in `deduped`) of the fix that kept it.
  const editKeyToOwner = new Map<string, number>();
  const deduped: FixResult[] = [];
  const alsoResolves: Set<string>[] = [];
  const requires: number[][] = [];
  const planned: PlannedFix[] = [];

  for (const fix of fixes) {
    const owners = new Set<number>();
    const own = new Set<string>();
    const edits = fix.edits.filter((edit) => {
      const key = editIdentity(edit);
      // One repo in front of two databases is tagged once.
      if (own.has(key)) return false;
      own.add(key);
      const owner = editKeyToOwner.get(key);
      if (owner === undefined) return true;
      owners.add(owner);
      return false;
    });
    for (const owner of owners) {
      if (deduped[owner].ruleId !== fix.ruleId)
        alsoResolves[owner].add(fix.ruleId);
    }
    // Drop fixes whose every edit was deduped away (no work left). Fixes
    // that started with zero edits — legitimate no-op announcements —
    // pass through untouched.
    const isAbsorbed = fix.edits.length > 0 && edits.length === 0;
    const index = deduped.length;
    planned.push({ fix, parts: isAbsorbed ? [...owners] : [index] });
    if (isAbsorbed) continue;
    for (const edit of edits) editKeyToOwner.set(editIdentity(edit), index);
    deduped.push(edits.length === fix.edits.length ? fix : { ...fix, edits });
    alsoResolves.push(new Set());
    requires.push([...owners].sort((a, b) => a - b));
  }

  const merged = new Map<string, Set<string>>();
  deduped.forEach((fix, i) => {
    if (alsoResolves[i].size === 0) return;
    const set = merged.get(fix.ruleId) ?? new Set<string>();
    for (const rule of alsoResolves[i]) set.add(rule);
    merged.set(fix.ruleId, set);
  });
  const mergedRules: Record<string, readonly string[]> = {};
  for (const [keeper, subsumed] of merged) {
    mergedRules[keeper] = [...subsumed].sort((a, b) => a.localeCompare(b));
  }

  return {
    fixes: deduped,
    mergedRules,
    alsoResolves: alsoResolves.map((set) =>
      [...set].sort((a, b) => a.localeCompare(b)),
    ),
    requires,
    planned,
  };
};

const flattenViolations = (
  results: readonly RuleResult[],
  model: Model,
): CheckViolation[] => {
  const out: CheckViolation[] = [];
  for (const result of results) {
    for (const v of result.violations) {
      // Anchor on the rule-set location if present; otherwise look
      // up the target node by kind. `targetKind` removes the old
      // "try both maps" guess that boundary-level rules used to
      // depend on.
      const fallbackLoc =
        v.targetKind === "element"
          ? model.elements[v.target]?.sourceLocation
          : model.boundaries[v.target]?.sourceLocation;
      const sourceLocation = v.sourceLocation ?? fallbackLoc;
      out.push({
        ruleId: result.name,
        target: v.target,
        targetKind: v.targetKind,
        message: v.message,
        severity: "error",
        ...(sourceLocation ? { sourceLocation } : {}),
        ...(v.relatedLocations && v.relatedLocations.length > 0
          ? { relatedLocations: v.relatedLocations }
          : {}),
      });
    }
  }
  return out;
};

const buildSummary = (results: readonly RuleResult[]): CheckSummary => {
  let failed = 0;
  let passed = 0;
  let violations = 0;
  for (const r of results) {
    if (r.violations.length === 0) passed += 1;
    else {
      failed += 1;
      violations += r.violations.length;
    }
  }
  return { failed, passed, violations };
};

interface ApplyFixesResult {
  /** Fixes whose edits landed (a fix lands whole or not at all). */
  readonly applied: number;
  readonly skipped: readonly CheckSkippedFix[];
  readonly remaining: number;
  readonly remainingViolations: readonly CheckViolation[];
  readonly remainingSummary: CheckSummary;
  readonly writePath: string;
  readonly writtenPaths: readonly string[];
  readonly rejected: readonly EditGroupRejection[];
  /** The fixed source, as loaded and checked again. */
  readonly after: LoadResult;
  readonly afterResults: readonly RuleResult[];
}

/** `edit` with its inserted lines ending in CRLF when the file uses CRLF. */
const withEol = (edit: SourceEdit, crlf: boolean): SourceEdit => {
  if (!crlf || !("content" in edit)) return edit;
  return { ...edit, content: edit.content.replaceAll(/\r?\n/g, "\r\n") };
};

// Identity of a loader issue across the pre- and post-fix loads. Loader
// warnings are keyed without their message, which may quote positions the
// fix shifted.
const issueKey = (issue: ModelIssue): string =>
  issue.kind === "loader-warning"
    ? `${issue.kind}\u0000${issue.source}\u0000${issue.code}\u0000${issue.element ?? ""}`
    : JSON.stringify(issue);

/** Issues in `after` beyond those already in `before` (as a multiset). */
const newIssues = (
  before: readonly ModelIssue[],
  after: readonly ModelIssue[],
): ModelIssue[] => {
  const budget = new Map<string, number>();
  for (const issue of before) {
    const key = issueKey(issue);
    budget.set(key, (budget.get(key) ?? 0) + 1);
  }
  return after.filter((issue) => {
    // A hint about what the source leaves out, not something it lost: a
    // fix that names a nested element only changes its list.
    if (issue.kind === "relations-not-detailed") return false;
    const key = issueKey(issue);
    const left = budget.get(key) ?? 0;
    budget.set(key, left - 1);
    return left <= 0;
  });
};

/** Whether `edit`'s offsets lie inside a text of `length` characters. */
const editWithin = (edit: SourceEdit, length: number): boolean => {
  const loc = editLocation(edit);
  const { offset: start } = loc.start;
  const { offset: end } = loc.end;
  return start >= 0 && start <= end && end <= length;
};

/** A fix whose edits can't be applied is its rule's error, not a parse error. */
const badFixEdit = (
  fix: FixResult,
  effective: readonly RuleDefinition[],
  detail: string,
): ToolError => {
  const rule = effective.find((r) => r.name === fix.ruleId);
  return new ToolError(
    rule ? ruleErrorKind(rule) : "internal.unexpected",
    `Rule "${fix.ruleId}" returned a fix that ${detail} — nothing was written.`,
    { rule: fix.ruleId, hook: "fix" },
  );
};

/** What to do about a skipped fix, given what is left after the others. */
const skippedFixAdvice = (
  ruleId: string,
  remaining: readonly CheckViolation[],
  isFixableOnRerun: boolean | undefined,
): string => {
  if (isFixableOnRerun === undefined) return "";
  if (!remaining.some((v) => v.ruleId === ruleId)) return "";
  return isFixableOnRerun
    ? " Re-run `aact check --fix` to retry it against the updated source."
    : " Another run would not apply it either — fix it by hand.";
};

const conflictDiagnostic = (
  fixes: readonly FixResult[],
  rejection: EditGroupRejection,
  remaining: readonly CheckViolation[],
  isFixableOnRerun: boolean | undefined,
): Diagnostic => {
  const fix = fixes[rejection.group];
  const advice = skippedFixAdvice(fix.ruleId, remaining, isFixableOnRerun);
  const fixContext = { rule: fix.ruleId, fix: fix.description };
  if (rejection.reason === "requires") {
    const required = fixes[rejection.requiredGroup];
    return {
      kind: "fix.editConflict",
      message: `Skipped the ${fix.ruleId} fix "${fix.description}": it shares edits with the ${required.ruleId} fix "${required.description}", which was skipped.${advice}`,
      severity: "warning",
      context: {
        ...fixContext,
        requires: required.ruleId,
        requiresFix: required.description,
      },
    };
  }
  const keptLoc = editLocation(rejection.conflictsWith);
  const skippedLoc = editLocation(rejection.skipped);
  const other = fixes[rejection.conflictsWithGroup];
  const against =
    rejection.conflictsWithGroup === rejection.group
      ? "another edit of the same fix"
      : `the ${other.ruleId} fix "${other.description}"`;
  return {
    kind: "fix.editConflict",
    // User-facing message uses display paths (relative to cwd when
    // possible). The `context` record keeps absolute `formatLocation`
    // strings so JSON / SARIF consumers can round-trip back to the file
    // system without guessing cwd.
    message: `Skipped the ${fix.ruleId} fix "${fix.description}" whole: its ${rejection.skipped.kind} at ${formatLocationDisplay(skippedLoc)} overlaps ${against} (${rejection.conflictsWith.kind} at ${formatLocationDisplay(keptLoc)}).${advice}`,
    severity: "warning",
    context: {
      ...fixContext,
      kept: rejection.conflictsWith.kind,
      keptAt: formatLocation(keptLoc),
      keptRule: other.ruleId,
      skipped: rejection.skipped.kind,
      skippedAt: formatLocation(skippedLoc),
    },
  };
};

/** The fixes that land together, and the files with them applied. */
interface PlannedWrites {
  readonly selection: ReturnType<typeof selectEditGroups>;
  readonly originals: ReadonlyMap<string, string>;
  readonly written: readonly (readonly [file: string, content: string])[];
}

const planWrites = (
  { fixes, requires }: GeneratedFixes,
  effective: readonly RuleDefinition[],
  snapshot: ReadonlyMap<string, string>,
): PlannedWrites => {
  // Edits name their own file: with `!include`, an element can live in an
  // included file rather than in `source.path`. Only files the model was
  // loaded from can be edited, and only inside their text as loaded.
  const originals = new Map<string, string>();
  for (const fix of fixes) {
    for (const edit of fix.edits) {
      const file = path.resolve(editLocation(edit).file);
      const text = snapshot.get(file);
      if (text === undefined)
        throw badFixEdit(
          fix,
          effective,
          `edits ${file}, which is not a source file of the model`,
        );
      if (!editWithin(edit, text.length))
        throw badFixEdit(
          fix,
          effective,
          `has an edit outside ${file} (offsets beyond its ${text.length} characters)`,
        );
      originals.set(file, text);
    }
  }

  // Each fix is one unit: it lands whole or not at all. The range-based
  // applier then splices every accepted edit of a file in one pass
  // (reverse offset order) instead of running fixes sequentially on the
  // already-mutated string, which would invalidate later source ranges.
  const selection = selectEditGroups(
    fixes.map((f, i) => ({ edits: f.edits, requires: requires[i] })),
    (file) => originals.get(path.resolve(file)) ?? "",
  );
  const editsByFile = new Map<string, SourceEdit[]>();
  for (const index of selection.accepted) {
    for (const edit of fixes[index].edits) {
      const file = path.resolve(editLocation(edit).file);
      const list = editsByFile.get(file) ?? [];
      list.push(edit);
      editsByFile.set(file, list);
    }
  }
  const written: [string, string][] = [];
  for (const [file, edits] of editsByFile) {
    const original = originals.get(file)!;
    // Rules frame their content with `\n`; a CRLF file gets CRLF lines.
    const crlf = original.includes("\r\n");
    written.push([
      file,
      applyEdits(
        original,
        edits.map((edit) => withEol(edit, crlf)),
      ).content,
    ]);
  }
  return { selection, originals, written };
};

/** Fixes `selection` leaves out, by index. */
const skippedIn = (selection: PlannedWrites["selection"]): number[] =>
  [...new Set(selection.rejected.map((r) => r.group))].sort((a, b) => a - b);

const describeNewIssues = (broken: readonly ModelIssue[]): string =>
  `the fixed source has ${broken.length} new loader ${broken.length === 1 ? "issue" : "issues"} — ${broken.map((i) => issueToDiagnostic(i).message).join("; ")}`;

const applyFixes = async (
  config: AactConfig,
  generated: GeneratedFixes,
  effective: readonly RuleDefinition[],
  issuesBefore: readonly ModelIssue[],
  snapshot: ReadonlyMap<string, string>,
): Promise<ApplyFixesResult> => {
  const { fixes } = generated;
  // Fixes всегда пишутся обратно в `source.path`. v2 `writePath`
  // dropped: JSON-source случай отрезан upstream guard'ом, остальные
  // форматы (DSL / PUML / etc.) являются и source и target.
  const writePath = path.resolve(config.source.path);

  const { selection, originals, written } = planWrites(
    generated,
    effective,
    snapshot,
  );
  const accepted = new Set(selection.accepted);
  const applied = fixes.filter(
    (f, i) => accepted.has(i) && f.edits.length > 0,
  ).length;
  const skipped: CheckSkippedFix[] = skippedIn(selection).map((index) => ({
    index,
    ruleId: fixes[index].ruleId,
    description: fixes[index].description,
  }));

  // Re-check тот же файл после write — иначе false-green CI скрывает
  // non-fixable violations. v2 имел short-circuit для JSON→DSL flow,
  // но JSON-source теперь refused upstream — re-load всегда возможен.
  // Post-fix violations + summary become the envelope's authoritative
  // state so `data.violations` and `exitCode` always agree.
  // A failed write (read-only file, full disk) or a fix that leaves the
  // source unparseable must not leave a half-applied multi-file fix on
  // disk: put every file already touched back the way it was.
  const touched: string[] = [];
  const restore = async (): Promise<void> => {
    for (const file of touched) {
      await writeFileAtomic(file, originals.get(file)!).catch(() => {});
    }
  };
  // Nothing is written if any file changed since the model was loaded:
  // the edits' offsets index into the old text.
  for (const [file] of written)
    await assertUnchanged(file, originals.get(file)!);
  let after: LoadResult;
  try {
    after = await withInterruptRestore(originals, touched, async () => {
      for (const [file, content] of written) {
        touched.push(file);
        await writeFileAtomic(file, content);
      }
      return loadModel(config);
    });
  } catch (error) {
    await restore();
    throw error;
  }
  // A fix whose result the loader only partly understands (a relationship
  // it drops, a reference it can't resolve) silently loses architecture —
  // the re-check would even look cleaner. Treat that as a failed fix: put
  // every file back and stop with a tool error instead of claiming success.
  const broken = newIssues(issuesBefore, after.issues);
  if (broken.length > 0) {
    await restore();
    throw new ToolError(
      "fix.rolledBack",
      `--fix rolled back, no files changed: ${describeNewIssues(broken)}. This is an aact bug; apply the fix by hand (see --dry-run) and report it.`,
      {
        issues: String(broken.length),
        first: issueToDiagnostic(broken[0]).message,
      },
    );
  }
  let afterResults: RuleResult[];
  try {
    afterResults = runRules(after.model, config.rules, effective);
  } catch (error) {
    await restore();
    if (!(error instanceof ToolError)) throw error;
    throw new ToolError(
      error.kind,
      `--fix rolled back, no files changed. On the fixed source: ${error.message}`,
      error.context,
    );
  }
  const remainingViolations = flattenViolations(afterResults, after.model);
  const remainingSummary = buildSummary(afterResults);
  return {
    applied,
    skipped,
    remaining: remainingViolations.length,
    remainingViolations,
    remainingSummary,
    writePath,
    writtenPaths: written.map(([file]) => file),
    rejected: selection.rejected,
    after,
    afterResults,
  };
};

interface Rerun {
  /** How many fixes the next run would apply. */
  readonly count: number;
  /** Every fix it would plan, and whether it lands. */
  readonly fixes: readonly {
    readonly fix: FixResult;
    readonly lands: boolean;
  }[];
  readonly warnings: readonly Diagnostic[];
}

/** Whether the next run would apply a fix this one skipped, if one can tell. */
const isInRerun = (
  skipped: FixResult,
  { fixes }: Rerun,
): boolean | undefined => {
  const sameRule = fixes.filter(({ fix }) => fix.ruleId === skipped.ruleId);
  const same = sameRule.filter(
    ({ fix }) => fix.description === skipped.description,
  );
  // Without the same fix, one of the same rule may stand in for it.
  const candidates = same.length > 0 ? same : sameRule;
  if (!candidates.some(({ lands }) => lands)) return false;
  return same.length > 0 && same.every(({ lands }) => lands) ? true : undefined;
};

const changesText = (
  edit: SourceEdit,
  textOf: (file: string) => string,
): boolean => {
  const { file, start, end } = editLocation(edit);
  return (
    edit.kind !== "replace" ||
    textOf(file).slice(start.offset, end.offset) !== edit.content
  );
};

/**
 * What a second `--fix` would do with the fixed source. The first run
 * plans every fix against the original text, so a fix it skipped or
 * withheld may be possible now — or not, and then advice to re-run sends
 * people in circles.
 */
const planRerun = async (
  { after, afterResults }: Pick<ApplyFixesResult, "after" | "afterResults">,
  config: AactConfig,
  syntax: FormatSyntax,
  effective: readonly RuleDefinition[],
): Promise<Rerun | undefined> => {
  if (afterResults.every((r) => r.violations.length === 0))
    return { count: 0, fixes: [], warnings: [] };
  try {
    const entry = config.source.path;
    const snapshot = await snapshotSources(after.model, entry);
    const { result: generated, warnings } = captureFixWarnings(() =>
      generateFixes(
        after.model,
        afterResults,
        config.rules,
        syntax,
        effective,
        entry,
        after,
        snapshot,
      ),
    );
    const { fixes, requires, planned } = generated;
    const textOf = (file: string): string =>
      snapshot.get(path.resolve(file)) ?? "";
    const edits = fixes.flatMap((f) => f.edits);
    // The next run would stop with an error, not fix anything.
    if (edits.some((e) => !editWithin(e, textOf(editLocation(e).file).length)))
      return undefined;
    const accepted = new Set(
      selectEditGroups(
        fixes.map((f, i) => ({ edits: f.edits, requires: requires[i] })),
        textOf,
      ).accepted,
    );
    const lands = fixes.map(
      (f, i) =>
        accepted.has(i) && f.edits.some((edit) => changesText(edit, textOf)),
    );
    return {
      count: lands.filter(Boolean).length,
      fixes: planned.map(({ fix, parts }) => ({
        fix,
        lands: parts.every((part) => lands[part]),
      })),
      warnings,
    };
  } catch {
    // The files are written and checked: a custom rule that fails on them
    // only leaves this hint out.
    return undefined;
  }
};

// -----------------------------------------------------------------------------
// Pure executor (testable without citty / process.exit)
// -----------------------------------------------------------------------------

export interface CheckArgs {
  readonly fix?: boolean;
  readonly "dry-run"?: boolean;
}

const resolveMode = (args: CheckArgs): CheckMode => {
  if (args["dry-run"]) return "dry-run";
  if (args.fix) return "fix";
  return "check";
};

// A violation is "the same" across the pre- and post-fix runs when the rule
// and the offending node match — the message can legitimately change (a
// shared DB loses one accessor, a cycle gets shorter).
const violationKey = (v: CheckViolation): string =>
  `${v.ruleId}\u0000${v.targetKind}\u0000${v.target}`;

const compareViolations = (
  before: readonly CheckViolation[],
  after: readonly CheckViolation[],
): { readonly resolved: number; readonly introduced: number } => {
  // Counted per violation, not per node: one node can carry several
  // violations of the same rule (an ACL the gateway rule flags twice).
  const count = (list: readonly CheckViolation[]): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const v of list) {
      const key = violationKey(v);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
  };
  const surplus = (
    from: Map<string, number>,
    minus: Map<string, number>,
  ): number => {
    let n = 0;
    for (const [key, c] of from) n += Math.max(0, c - (minus.get(key) ?? 0));
    return n;
  };
  const beforeCounts = count(before);
  const afterCounts = count(after);
  return {
    resolved: surplus(beforeCounts, afterCounts),
    introduced: surplus(afterCounts, beforeCounts),
  };
};

/**
 * Compares the violations before and after a fix one by one. Of several of
 * one rule on one node, those with the same message are the ones that stay.
 */
const planOutcomes = (
  before: readonly CheckViolation[],
  after: readonly CheckViolation[],
): Pick<CheckFixPlan, "violations" | "introduced"> => {
  const left = new Map<string, CheckViolation[]>();
  for (const v of after) {
    const list = left.get(violationKey(v));
    if (list) list.push(v);
    else left.set(violationKey(v), [v]);
  }
  const take = (
    v: CheckViolation,
    isIt: (candidate: CheckViolation) => boolean,
  ): CheckViolation | undefined => {
    const list = left.get(violationKey(v)) ?? [];
    const at = list.findIndex((candidate) => isIt(candidate));
    return at === -1 ? undefined : list.splice(at, 1)[0];
  };
  const unchanged = before.map(
    (v) => take(v, ({ message }) => message === v.message) !== undefined,
  );
  const violations = before.map((v, i): CheckPlannedOutcome => {
    if (unchanged[i]) return { outcome: "unchanged" };
    const now = take(v, () => true);
    return now
      ? { outcome: "changed", message: now.message }
      : { outcome: "resolved" };
  });
  const introduced = [...left.values()].flat().map((v) => ({
    ...v,
    sourceLocation: undefined,
    relatedLocations: undefined,
  }));
  return { violations, introduced };
};

/**
 * What `--fix` would lead to, without writing anything: the same fixes
 * applied to the same text, which is then loaded from memory and checked.
 * `undefined` when that can't be told.
 */
const predictFix = async (
  config: AactConfig,
  generated: GeneratedFixes,
  effective: readonly RuleDefinition[],
  { model, issues }: LoadResult,
  violations: readonly CheckViolation[],
): Promise<{ plan: CheckFixPlan; problem?: Diagnostic } | undefined> => {
  const rolledBack = (reason: string) => ({
    plan: {
      result: "rolledBack" as const,
      violations: violations.map(() => ({ outcome: "unchanged" as const })),
      introduced: [],
    },
    problem: {
      kind: "fix.rolledBack" as const,
      message: `--fix would fail and leave every file as it is: ${reason}`,
      severity: "warning" as const,
    },
  });
  try {
    const { selection, written } = planWrites(
      generated,
      effective,
      await snapshotSources(model, config.source.path),
    );
    const texts = new Map(written);
    const unread = new Set(texts.keys());
    const after = await loadModel(config, {
      get: (file) => {
        unread.delete(file);
        return texts.get(file);
      },
    });
    // The loader read the files on disk: this is not the planned model.
    if (unread.size > 0) return undefined;
    const broken = newIssues(issues, after.issues);
    if (broken.length > 0) return rolledBack(describeNewIssues(broken));
    const results = runRules(after.model, config.rules, effective);
    const skipped = skippedIn(selection);
    return {
      plan: {
        result: "applied",
        ...planOutcomes(violations, flattenViolations(results, after.model)),
        ...(skipped.length > 0 ? { skipped } : {}),
      },
    };
  } catch (error) {
    return error instanceof ToolError ? rolledBack(error.message) : undefined;
  }
};

const FLUSH = Symbol("flush");

/**
 * Rules explain a withheld fix ("would create a dependency cycle — fix
 * manually") through `consola.warn`, the only channel the rule layer has.
 * Printed directly, that text landed on stderr during a plain `check` and
 * never reached the JSON envelope. Capture it while fixes are generated and
 * hand it back as diagnostics instead.
 */
const captureFixWarnings = <T>(
  run: () => T,
): { readonly result: T; readonly warnings: readonly Diagnostic[] } => {
  const warnings: Diagnostic[] = [];
  const { reporters: saved, throttle } = consola.options;
  // Consola holds back a message repeated within a second and prints it
  // later, past this capture.
  consola.options.throttle = 0;
  // What it holds back from before comes out with the next message: let
  // that be one nobody sees.
  consola.setReporters([
    {
      log: (entry, context) => {
        if (entry.args[0] === FLUSH) return;
        for (const reporter of saved) reporter.log(entry, context);
      },
    },
  ]);
  consola.fatal(FLUSH);
  consola.setReporters([
    {
      log: (entry) => {
        // Only warnings and errors mean a fix was withheld; info-level
        // notes ("picked X as the owner") are not skips.
        if (entry.level > 1) return;
        const message = entry.args.map(String).join(" ");
        if (warnings.some((w) => w.message === message)) return;
        const rule = /^fix (\S+):/u.exec(message)?.[1];
        warnings.push({
          kind: "fix.skipped",
          message,
          severity: "warning",
          ...(rule ? { context: { rule } } : {}),
        });
      },
    },
  ]);
  try {
    return { result: run(), warnings };
  } finally {
    consola.setReporters(saved);
    consola.options.throttle = throttle;
  }
};

const computeExitCode = (
  violationsCount: number,
  fixesApplied: CheckFixesApplied | undefined,
): ExitCode => {
  if (fixesApplied) return fixesApplied.remaining > 0 ? 1 : 0;
  return violationsCount > 0 ? 1 : 0;
};

/** The entry file's text, or `undefined` when it can't be read (yet). */
const readEntry = async (file: string): Promise<string | undefined> => {
  try {
    return await readSourceText(path.resolve(file));
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return undefined;
  }
};

/** Every file the model's nodes were declared in. */
const modelFiles = (model: Model): Set<string> => {
  const files = new Set<string>();
  const add = (loc: SourceLocation | undefined): void => {
    if (loc) files.add(path.resolve(loc.file));
  };
  for (const element of Object.values(model.elements)) {
    add(element.sourceLocation);
    for (const rel of element.relations) add(rel.sourceLocation);
  }
  for (const boundary of Object.values(model.boundaries)) {
    add(boundary.sourceLocation);
    for (const rel of boundary.relations ?? []) add(rel.sourceLocation);
  }
  return files;
};

/**
 * The text of each source file as the model was loaded from it, decoded
 * strictly as UTF-8. Fixes are computed against and spliced into exactly
 * this text.
 */
const snapshotSources = async (
  model: Model,
  entry: string,
  entryBefore?: string,
): Promise<Map<string, string>> => {
  const snapshot = new Map<string, string>();
  const entryPath = path.resolve(entry);
  for (const file of new Set([entryPath, ...modelFiles(model)])) {
    let text: string;
    try {
      text = await readSourceText(file);
    } catch (error) {
      if (error instanceof ToolError) throw error;
      continue;
    }
    if (file === entryPath && entryBefore !== undefined && text !== entryBefore)
      throw new ToolError(
        "fix.sourceChanged",
        `--fix stopped, no files changed: ${file} changed while aact was loading it. Run \`aact check --fix\` again.`,
        { file },
      );
    snapshot.set(file, text);
  }
  return snapshot;
};

/** Loader notes quoted in the "nothing to check" error. */
const MAX_REASONS_SHOWN = 5;

/**
 * Every rule passes on a model without elements, so a source aact could
 * not make sense of would look like a clean architecture in CI. The
 * loader's notes usually say why, and an error drops the diagnostics
 * collected so far — so they go into the message.
 */
const assertNotEmpty = (
  model: Model,
  notes: readonly Diagnostic[],
  source: { readonly path: string; readonly type: string },
): void => {
  if (Object.keys(model.elements).length > 0) return;
  const reasons = notes.slice(0, MAX_REASONS_SHOWN).map((n) => n.message);
  const more = notes.length - reasons.length;
  if (more > 0) reasons.push(`…and ${more} more`);
  throw new ToolError(
    "model.empty",
    [
      `No elements found in ${source.path}, so there is nothing to check. Make sure the path is right and the source declares elements aact reads as "${source.type}".`,
      ...reasons.map((reason) => `  ${reason}`),
    ].join("\n"),
    { path: source.path, type: source.type },
  );
};

export const executeCheck = async (
  config: AactConfig,
  args: CheckArgs,
): Promise<ExecuteResult<CheckData>> => {
  const diagnostics: Diagnostic[] = [];
  const effective = buildEffectiveRules(config.customRules);
  assertNoUnknownRules(config.rules, effective);

  const mode = resolveMode(args);
  // --fix splices offsets into the text the model was built from: read the
  // entry file before loading too, so an edit landing in between is caught.
  const entryBefore =
    mode === "fix" ? await readEntry(config.source.path) : undefined;
  const loaded = await loadModel(config);
  const { model, issues } = loaded;
  for (const issue of issues) diagnostics.push(issueToDiagnostic(issue));
  assertNotEmpty(model, diagnostics, config.source);
  const snapshot =
    mode === "fix"
      ? await snapshotSources(model, config.source.path, entryBefore)
      : undefined;

  const results = runRules(model, config.rules, effective);
  // A config without `rules` (or with every rule off) checks nothing; a
  // clean exit 0 would read as "architecture is fine" in CI.
  if (results.length === 0) {
    diagnostics.push({
      kind: "config.noRulesEnabled",
      message:
        "No rules are enabled, so nothing was checked. Enable rules under `rules` in the config (run `aact rule list` to see them).",
      severity: "warning",
    });
  }
  const violations = flattenViolations(results, model);
  const summary = buildSummary(results);

  let suggestedFixes: readonly FixResult[] = [];
  let generatedFixes: GeneratedFixes | undefined;
  let fixSyntax: FormatSyntax | undefined;
  let fixWarnings: readonly Diagnostic[] = [];
  if (violations.length > 0) {
    const fixCap = await resolveFixCapability(config);
    // Fixes are computed in every mode (they ship in `suggestedFixes`), but
    // "this format can't --fix" only means something to someone who asked
    // for --fix / --dry-run. In a plain check it reads as a user error.
    if (fixCap.diagnostic && mode !== "check") {
      diagnostics.push(fixCap.diagnostic);
    }
    if (fixCap.capability) {
      const { syntax } = fixCap.capability;
      fixSyntax = syntax;
      const { result: generated, warnings } = captureFixWarnings(() =>
        generateFixes(
          model,
          results,
          config.rules,
          syntax,
          effective,
          config.source.path,
          loaded,
          snapshot,
        ),
      );
      suggestedFixes = generated.fixes;
      generatedFixes = generated;
      // Same reasoning as unsupportedFix above: why a fix was withheld only
      // matters to someone asking for fixes.
      if (mode !== "check") fixWarnings = warnings;
    }
  }

  let fixesApplied: CheckFixesApplied | undefined;
  // In `--fix` mode `data.violations` / `data.summary` are overwritten
  // with the post-fix re-check so the envelope's authoritative state
  // matches `exitCode`. Pre-fix data moves to `fixesApplied.before` for
  // audit. Outside `--fix` these stay pointing at the initial run.
  let finalViolations: readonly CheckViolation[] = violations;
  let finalSummary: CheckSummary = summary;
  let conflicts: readonly Diagnostic[] = [];
  if (
    mode === "fix" &&
    snapshot &&
    generatedFixes &&
    fixSyntax &&
    suggestedFixes.length > 0
  ) {
    const result = await applyFixes(
      config,
      generatedFixes,
      effective,
      issues,
      snapshot,
    );
    const rerun =
      result.applied > 0
        ? await planRerun(result, config, fixSyntax, effective)
        : // Nothing was written: another run is this one again.
          { count: 0, fixes: [], warnings: fixWarnings };
    // What was withheld at first may have been fixed since, or be fixable.
    if (rerun) fixWarnings = rerun.warnings;
    const { resolved, introduced } = compareViolations(
      violations,
      result.remainingViolations,
    );
    fixesApplied = {
      count: result.applied,
      remaining: result.remaining,
      resolved,
      introduced,
      writePath: result.writePath,
      writtenPaths: result.writtenPaths,
      ...(result.skipped.length > 0
        ? {
            skipped: result.skipped.map((s) => {
              const again = rerun && isInRerun(suggestedFixes[s.index], rerun);
              return again === undefined ? s : { ...s, fixableOnRerun: again };
            }),
          }
        : {}),
      ...(rerun ? { fixableOnRerun: rerun.count } : {}),
      before: { violations, summary },
    };
    finalViolations = result.remainingViolations;
    finalSummary = result.remainingSummary;
    // Surface every edit conflict — silent drops here would defeat
    // the whole point of moving from string-matching to range-based
    // edits. Each conflict is its own diagnostic so the user can see
    // exactly what landed and what didn't.
    conflicts = result.rejected.map((rejection) =>
      conflictDiagnostic(
        suggestedFixes,
        rejection,
        result.remainingViolations,
        rerun && isInRerun(suggestedFixes[rejection.group], rerun),
      ),
    );
  }
  diagnostics.push(...fixWarnings, ...conflicts);
  const prediction =
    mode === "dry-run" && generatedFixes && suggestedFixes.length > 0
      ? await predictFix(config, generatedFixes, effective, loaded, violations)
      : undefined;
  if (prediction?.problem) diagnostics.push(prediction.problem);

  const ruleCatalogue = buildRuleCatalogue(config.rules, effective);
  const mergedRules = generatedFixes?.mergedRules ?? {};
  const hasMerges = Object.keys(mergedRules).length > 0;

  return {
    data: {
      mode,
      violations: finalViolations,
      suggestedFixes,
      summary: finalSummary,
      rules: ruleCatalogue,
      ...(hasMerges
        ? {
            mergedFixes: mergedRules,
            alsoResolves: generatedFixes!.alsoResolves,
          }
        : {}),
      ...(fixesApplied ? { fixesApplied } : {}),
      ...(prediction ? { fixPlan: prediction.plan } : {}),
    },
    exitCode: computeExitCode(finalViolations.length, fixesApplied),
    diagnostics,
  };
};

// -----------------------------------------------------------------------------
// Text rendering
// -----------------------------------------------------------------------------

// Severity → coloured cell / annotation level. Today every violation is
// "error"; the switches are in place so warning/note render correctly the
// moment configurable severity ships — no renderer change needed then.
const severityCell = (severity: CheckViolation["severity"]): string => {
  switch (severity) {
    case "warning": {
      return colors.yellow("warning");
    }
    case "info": {
      return colors.cyan("info");
    }
    default: {
      return colors.red("error");
    }
  }
};

const githubLevel = (severity: CheckViolation["severity"]): string => {
  switch (severity) {
    case "warning": {
      return "warning";
    }
    case "info": {
      return "notice";
    }
    default: {
      return "error";
    }
  }
};

/** As `escapeData` / `escapeProperty` of `@actions/core` do it: a line
 *  break would end the command, `,` and `:` a property. */
const escapeAnnotation = (text: string): string =>
  text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
const escapeAnnotationProperty = (text: string): string =>
  escapeAnnotation(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

const renderGithubAnnotations = (
  data: CheckData,
  sink: NodeJS.WritableStream,
): void => {
  for (const v of data.violations) {
    // GitHub Actions annotation format:
    //   ::error file=<path>,line=<L>,col=<C>,title=<rule>::<msg>
    // Without `file`/`line` the annotation appears only in the
    // workflow log; with them it surfaces as an inline PR comment
    // anchored to the offending position (`SourceLocation` from Model).
    const loc = v.sourceLocation;
    const locAttrs = loc
      ? `file=${escapeAnnotationProperty(loc.file)},line=${loc.start.line},col=${loc.start.col},`
      : "";
    const message = escapeAnnotation(`${v.target}: ${v.message}`);
    sink.write(
      `::${githubLevel(v.severity)} ${locAttrs}title=${escapeAnnotationProperty(v.ruleId)}::${message}\n`,
    );
  }
};

/**
 * Lint-style violation table, one line per violation:
 *
 *   path/arch.dsl:12:5  error  acl   payments_api: calls external system X
 *   path/arch.dsl:18:1  error  crud  payments_api: directly accesses db_users
 *
 * Columns auto-align by widest cell. The location column is clickable
 * (OSC8) when stdout is a TTY-with-hyperlinks; falls back to plain
 * text in CI / piped output. Violations without `sourceLocation` show
 * a dim `<file>:?:?` placeholder so column alignment stays stable.
 */
const renderViolationsTable = (
  data: CheckData,
  sink: NodeJS.WritableStream,
): void => {
  if (data.violations.length === 0) return;

  // Pre-compute the cells so we can right-align all three columns.
  const rows = data.violations.map((v) => {
    const loc = v.sourceLocation;
    // Display-only relativisation against cwd — the SourceLocation
    // itself stays absolute so linkSourceLocation can build a proper
    // editor deeplink URI further down.
    const locText = loc ? formatLocationDisplay(loc) : "";
    return {
      locText,
      sourceLocation: loc,
      ruleId: v.ruleId,
      severity: v.severity,
      target: v.target,
      message: v.message,
      relatedLocations: v.relatedLocations,
    };
  });

  const locWidth = Math.max(...rows.map((r) => r.locText.length), 1);
  const ruleWidth = Math.max(...rows.map((r) => r.ruleId.length));

  for (const r of rows) {
    // Order: pad → link → color (OSC 8 escapes would skew .length).
    // linkSourceLocation reads AACT_FILE_OPENER env to pick the
    // URL scheme — see src/cli/output/hyperlinks.ts for the
    // per-terminal logic.
    const paddedLoc = r.locText.padEnd(locWidth);
    const linked = linkSourceLocation(paddedLoc, r.sourceLocation);
    const locCell = colors.dim(linked);
    const severity = severityCell(r.severity);
    const ruleCell = colors.yellow(r.ruleId.padEnd(ruleWidth));
    const subject = colors.bold(r.target);
    sink.write(
      `  ${locCell}  ${severity}  ${ruleCell}  ${subject}: ${r.message}\n`,
    );

    // Related locations — indented `↳ <label>: <file>:<line>:<col>`
    // rows under the primary anchor. Each is independently
    // Cmd-clickable. Gives the consumer the *context* of the
    // violation (accessors, targets, cycle edges) without
    // re-reading source.
    if (r.relatedLocations && r.relatedLocations.length > 0) {
      const indent = " ".repeat(locWidth + 2);
      for (const rel of r.relatedLocations) {
        const relText = formatLocationDisplay(rel.sourceLocation);
        const relLink = linkSourceLocation(relText, rel.sourceLocation);
        const label = rel.message ? `${rel.message}: ` : "";
        const arrow = `↳ ${label}${relLink}`;
        sink.write(`  ${indent}${colors.dim(arrow)}\n`);
      }
    }
  }
  sink.write("\n");
};

const renderBoxSummary = (
  data: CheckData,
  fixableCount: number,
  sink: NodeJS.WritableStream,
): void => {
  if (data.summary.violations === 0) {
    sink.write(
      box(colors.green("No violations found."), {
        title: colors.green("✓ check"),
        style: { borderColor: "green" },
      }) + "\n",
    );
    return;
  }

  const violationsLabel =
    data.summary.violations === 1 ? "violation" : "violations";
  const rulesLabel = data.summary.failed === 1 ? "rule" : "rules";
  const fixableHas =
    fixableCount === 1 ? "rule has auto-fix" : "rules have auto-fix";
  const fixableLine =
    fixableCount > 0
      ? "\n" + colors.dim(`${fixableCount} ${fixableHas} — run with --fix`)
      : "";
  const headline =
    colors.red(`${data.summary.violations} ${violationsLabel}`) +
    " " +
    colors.dim("in") +
    " " +
    colors.red(`${data.summary.failed} ${rulesLabel}`) +
    fixableLine;
  sink.write(
    box(headline, {
      title: colors.red("✗ check"),
      style: { borderColor: "red" },
    }) + "\n",
  );
};

export type CheckTextMode = "human" | "github-actions";

const detectCheckTextMode = (): CheckTextMode =>
  process.env.GITHUB_ACTIONS ? "github-actions" : "human";

/**
 * Text-mode renderer for `aact check`. The `mode` parameter selects either
 * the human table (default for local terminals) or GitHub Actions
 * annotation lines (consumed by the Workflow UI). The default reads
 * `GITHUB_ACTIONS` from the env so production calls keep working without
 * threading mode through every layer; tests pass it explicitly. JSON mode
 * is handled by JsonReporter upstream, never reaches this function.
 */
export const renderCheckText = (
  envelope: Parameters<Renderer<CheckData>>[0],
  sink: Parameters<Renderer<CheckData>>[1],
  mode: CheckTextMode = detectCheckTextMode(),
): void => {
  const { data } = envelope;

  if (mode === "github-actions") {
    renderGithubAnnotations(data, sink);
    // Annotations carry the violations; what --fix did or --dry-run
    // would do has no annotation form, so it goes to the log as text.
    if (data.mode === "fix") renderFixOutcome(data, sink);
    else if (data.mode === "dry-run") renderDryRunPlan(data, sink);
    return;
  }

  // Mode-specific output shapes — each command has a distinct purpose:
  //   `check`     — diagnose: what's wrong
  //   `--dry-run` — plan:     what would be fixed and how (per-violation
  //                           inline annotation + planned edits)
  //   `--fix`     — apply:    what was just fixed (per-applied summary,
  //                           pre-fix violation table dropped)
  if (data.mode === "fix") {
    renderFixOutcome(data, sink);
    return;
  }
  if (data.mode === "dry-run") {
    renderDryRunPlan(data, sink);
    return;
  }

  renderViolationsTable(data, sink);

  const fixableRules = new Set(data.suggestedFixes.map((f) => f.ruleId)).size;
  renderBoxSummary(data, fixableRules, sink);
};

/** Whether `range` is the place of the violation, or one it names. */
const isAbout = (v: CheckViolation, range: SourceLocation): boolean =>
  [
    v.sourceLocation,
    ...(v.relatedLocations ?? []).map((r) => r.sourceLocation),
  ].some(
    (loc) =>
      loc?.file === range.file && loc.start.offset === range.start.offset,
  );

/**
 * Plan output for `aact check --dry-run`. For each violation: standard
 * row + inline annotation about whether an autofix exists, the rule's
 * fix description, and a compact preview of each planned edit. Closes
 * with a box that splits "fixable" vs "manual review".
 *
 * Differs from `check` (just the violation table) and `--fix` (only
 * the applied summary) — `--dry-run` is the "plan" mode that shows
 * BOTH what's wrong AND what `--fix` would do, without touching disk.
 */
const renderDryRunPlan = (
  data: CheckData,
  sink: NodeJS.WritableStream,
): void => {
  if (data.violations.length === 0) {
    sink.write(
      box(colors.green("No violations found."), {
        title: colors.green("✓ check (dry-run)"),
        style: { borderColor: "green" },
      }) + "\n",
    );
    return;
  }

  // Group fixes by rule so each violation can pull the matching plan.
  const fixesByRule = new Map<string, FixResult[]>();
  for (const fix of data.suggestedFixes) {
    const list = fixesByRule.get(fix.ruleId) ?? [];
    list.push(fix);
    fixesByRule.set(fix.ruleId, list);
  }
  // Rules whose fixes were absorbed by a sibling — used to label
  // "resolved together with X" when this rule's violations have no
  // direct fix in suggestedFixes.
  const resolvedByOtherRule = new Map<string, string>();
  const mergedFixes = data.mergedFixes ?? {};
  for (const keeper of Object.keys(mergedFixes)) {
    for (const subsumed of mergedFixes[keeper] ?? []) {
      resolvedByOtherRule.set(subsumed, keeper);
    }
  }

  const note = (text: string): void => {
    sink.write(colors.dim(`     → ${text}\n\n`));
  };
  const { fixPlan: plan } = data;
  const skipped = new Set(plan?.skipped);
  const shown = new Set<string>();
  /** The rule's fixes, the first time; whether they were still to show. */
  const showFixes = (ruleId: string): boolean => {
    const fixes = fixesByRule.get(ruleId) ?? [];
    if (fixes.length === 0 || shown.has(ruleId)) return false;
    shown.add(ruleId);
    for (const fix of fixes) {
      const isSkipped = skipped.has(data.suggestedFixes.indexOf(fix));
      renderDryRunFix(fix, isSkipped, sink);
    }
    return true;
  };
  // Without a plan the outcome is not known: "may be".
  const verb = (known: string): string => (plan ? known : `may be ${known}`);
  /** The violation's own fix is planned, but overlaps another one. */
  const isPostponed = (v: CheckViolation): boolean =>
    data.suggestedFixes.some(
      (fix, i) =>
        skipped.has(i) &&
        fix.ruleId === v.ruleId &&
        fix.edits.some((edit) => isAbout(v, editLocation(edit))),
    );
  let fixableCount = 0;
  let changedCount = 0;
  let postponedCount = 0;
  data.violations.forEach((v, i) => {
    renderViolationRow(v, sink);
    const own = fixesByRule.has(v.ruleId);
    const other = resolvedByOtherRule.get(v.ruleId);
    const planned = plan?.violations[i];
    if (plan?.result === "rolledBack") {
      if (own || other) {
        showFixes(v.ruleId);
        note("--fix would fail on this plan and change nothing");
        return;
      }
    } else if (planned?.outcome === "changed") {
      changedCount += 1;
      showFixes(v.ruleId);
      note(`stays after --fix, changed: ${planned.message}`);
      return;
    } else if (planned ? planned.outcome === "resolved" : own || other) {
      fixableCount += 1;
      if (own) {
        if (!showFixes(v.ruleId))
          note(verb(`covered by the ${v.ruleId} fix above`));
      } else if (other) {
        note(verb(`resolved together with ${other} fix`));
      } else {
        note("resolved by the fixes of other rules");
      }
      return;
    } else if (isPostponed(v)) {
      postponedCount += 1;
      showFixes(v.ruleId);
      note("overlaps another fix — run --fix a second time for this one");
      return;
    }
    note("no autofix — manual review");
  });
  // Planned, although no violation of the rule goes away.
  for (const ruleId of fixesByRule.keys()) {
    if (shown.has(ruleId)) continue;
    sink.write(`  ${colors.yellow(ruleId)}\n`);
    showFixes(ruleId);
  }
  const introduced = plan?.introduced ?? [];
  if (introduced.length > 0) {
    sink.write(colors.yellow("New after --fix:") + "\n");
    for (const v of introduced) {
      sink.write(
        `  ${colors.yellow("⚠")}  ${colors.yellow(v.ruleId)}  ${colors.bold(v.target)}: ${v.message}\n`,
      );
    }
    sink.write("\n");
  }

  const total = data.violations.length;
  const violationsWord = total === 1 ? "violation" : "violations";
  const counted = plan ?? data.suggestedFixes.length === 0;
  const fixes = data.suggestedFixes.length;
  const manual = total - fixableCount - postponedCount;
  renderDryRunBox(
    [
      colors.red(`${total} ${violationsWord}`),
      ...(counted
        ? [
            ...(fixableCount > 0
              ? [colors.green(`${fixableCount} fixable`)]
              : []),
            ...(postponedCount > 0
              ? [colors.yellow(`${postponedCount} on a second run`)]
              : []),
            ...(manual > 0 ? [colors.yellow(`${manual} manual`)] : []),
          ]
        : [colors.green(`${fixes} ${fixes === 1 ? "fix" : "fixes"} planned`)]),
      ...(introduced.length > 0
        ? [colors.red(`${introduced.length} new`)]
        : []),
    ],
    fixableCount + changedCount > 0,
    sink,
  );
};

const renderViolationRow = (
  v: CheckViolation,
  sink: NodeJS.WritableStream,
): void => {
  const locText = v.sourceLocation
    ? formatLocationDisplay(v.sourceLocation)
    : "";
  const paddedLoc = locText.padEnd(Math.max(locText.length, 1));
  const linked = linkSourceLocation(paddedLoc, v.sourceLocation);
  const severity = severityCell(v.severity);
  const ruleCell = colors.yellow(v.ruleId);
  const subject = colors.bold(v.target);
  sink.write(
    `  ${colors.dim(linked)}  ${severity}  ${ruleCell}  ${subject}: ${v.message}\n`,
  );
  if (v.relatedLocations && v.relatedLocations.length > 0) {
    const indent = " ".repeat(locText.length + 4);
    for (const rel of v.relatedLocations) {
      const relText = formatLocationDisplay(rel.sourceLocation);
      const relLink = linkSourceLocation(relText, rel.sourceLocation);
      const label = rel.message ? `${rel.message}: ` : "";
      const arrow = colors.dim(`↳ ${label}${relLink}`);
      sink.write(`  ${indent}${arrow}\n`);
    }
  }
};

const renderDryRunFix = (
  fix: FixResult,
  isSkipped: boolean,
  sink: NodeJS.WritableStream,
): void => {
  const why = isSkipped
    ? colors.dim("  (would be skipped: overlaps another edit)")
    : "";
  sink.write(colors.dim(`     → would `) + fix.description + why + "\n");
  for (const edit of fix.edits) renderDryRunEdit(edit, sink);
  sink.write("\n");
};

const renderDryRunEdit = (
  edit: SourceEdit,
  sink: NodeJS.WritableStream,
): void => {
  const action = editActionLabel(edit.kind);
  const anchorLoc =
    edit.kind === "remove" || edit.kind === "replace"
      ? edit.range
      : edit.anchor;
  const loc = formatLocationDisplay(anchorLoc);
  const linkedLoc = linkSourceLocation(loc, anchorLoc);
  sink.write(colors.dim(`       ${action} ${linkedLoc}`));
  if (edit.kind === "remove") {
    sink.write("\n");
    return;
  }
  const single = edit.content.replaceAll(/\s+/g, " ").trim();
  const compact = single.length > 64 ? single.slice(0, 61) + "…" : single;
  sink.write(colors.dim("  →  ") + colors.green(compact) + "\n");
};

const editActionLabel = (kind: SourceEdit["kind"]): string => {
  switch (kind) {
    case "replace": {
      return "replace";
    }
    case "remove": {
      return "remove";
    }
    case "insert-after": {
      return "insert after";
    }
    case "insert-before": {
      return "insert before";
    }
  }
};

const renderDryRunBox = (
  parts: readonly string[],
  isWorthApplying: boolean,
  sink: NodeJS.WritableStream,
): void => {
  const headline = parts.join(colors.dim(" · "));
  const subline = isWorthApplying ? colors.dim("run --fix to apply") : "";
  const content = subline ? `${headline}\n${subline}` : headline;
  sink.write(
    box(content, {
      title: colors.red("✗ check (dry-run)"),
      style: { borderColor: "red" },
    }) + "\n",
  );
};

const renderAppliedFixLine = (
  fix: FixResult,
  alsoResolves: readonly string[],
  skipped: boolean,
  retry: boolean,
  sink: NodeJS.WritableStream,
): void => {
  if (skipped) {
    const advice = retry ? " — re-run --fix" : "";
    const note = colors.dim(`(skipped: overlaps another edit${advice})`);
    sink.write(
      `  ${colors.yellow("✗")}  ${colors.yellow(fix.ruleId)}  ${fix.description}  ${note}\n`,
    );
    return;
  }
  const annotation =
    alsoResolves.length > 0
      ? "  " + colors.dim(`(also resolves: ${alsoResolves.join(", ")})`)
      : "";
  sink.write(
    `  ${colors.green("✓")}  ${colors.yellow(fix.ruleId)}  ${fix.description}${annotation}\n`,
  );
};

const renderRemainingViolations = (
  data: CheckData,
  sink: NodeJS.WritableStream,
): void => {
  sink.write(colors.yellow("Not auto-fixed:") + "\n");
  for (const v of data.violations) {
    const loc = v.sourceLocation
      ? colors.dim(formatLocationDisplay(v.sourceLocation)) + "  "
      : "";
    sink.write(
      `  ${colors.yellow("⚠")}  ${loc}${colors.yellow(v.ruleId)}  ${colors.bold(v.target)}: ${v.message}\n`,
    );
  }
  sink.write("\n");
};

const renderFixOutcomeBox = (
  applied: CheckFixesApplied,
  sink: NodeJS.WritableStream,
): void => {
  // Edits landed (count) and violations gone (resolved) tell different
  // stories — one edit can resolve two rules. `introduced` is the one that
  // must never hide inside a net number: a fix that closes four violations
  // and opens three is not "1 resolved".
  const { resolved, introduced } = applied;
  const fixLabel = applied.count === 1 ? "fix" : "fixes";
  const parts: string[] = [
    colors.green(`${applied.count} ${fixLabel} applied`),
  ];
  if (resolved !== applied.count || introduced > 0) {
    const label = resolved === 1 ? "violation" : "violations";
    parts.push(colors.green(`${resolved} ${label} resolved`));
  }
  if (introduced > 0) {
    const label = introduced === 1 ? "violation" : "violations";
    parts.push(colors.red(`${introduced} new ${label} introduced`));
  }
  if (applied.remaining > 0) {
    const label = applied.remaining === 1 ? "violation" : "violations";
    parts.push(colors.yellow(`${applied.remaining} ${label} remaining`));
  }
  const written = applied.writtenPaths?.length
    ? applied.writtenPaths
    : [applied.writePath];
  const wrote = colors.dim(
    `wrote ${written.map((p) => formatDisplayPath(p)).join(", ")}`,
  );
  const rerun = applied.fixableOnRerun ?? 0;
  const moreLabel = rerun === 1 ? "fix" : "fixes";
  const more =
    rerun > 0
      ? "\n" +
        colors.dim(`${rerun} more ${moreLabel} possible now — re-run --fix`)
      : "";
  const headline = parts.join(colors.dim(" · ")) + "\n" + wrote + more;

  const warn = applied.remaining > 0;
  const title = warn
    ? colors.yellow("⚠ check --fix")
    : colors.green("✓ check --fix");
  sink.write(
    box(headline, {
      title,
      style: { borderColor: warn ? "yellow" : "green" },
    }) + "\n",
  );
};

/**
 * Outcome-only output for `aact check --fix`. Shows the one-line summary
 * of each applied fix, then a result box ("N fix applied · M remaining")
 * — no duplicated pre-fix violation table.
 */
const renderFixOutcome = (
  data: CheckData,
  sink: NodeJS.WritableStream,
): void => {
  const applied = data.fixesApplied;
  // No applied fixes — either nothing was wrong (clean) or there were
  // violations with no autofix available. Fall back to the regular
  // diagnose layout so the user still sees what stayed.
  if (!applied || applied.count === 0) {
    renderViolationsTable(data, sink);
    // This was the run with --fix: don't suggest it again.
    renderBoxSummary(data, 0, sink);
    return;
  }

  const skipped = new Map((applied.skipped ?? []).map((s) => [s.index, s]));
  data.suggestedFixes.forEach((fix, i) => {
    renderAppliedFixLine(
      fix,
      data.alsoResolves?.[i] ?? [],
      skipped.has(i),
      skipped.get(i)?.fixableOnRerun === true,
      sink,
    );
  });
  sink.write("\n");

  if (applied.remaining > 0 && data.violations.length > 0) {
    renderRemainingViolations(data, sink);
  }

  renderFixOutcomeBox(applied, sink);
};

// -----------------------------------------------------------------------------
// Command definition
// -----------------------------------------------------------------------------

export const check = cliCommandWithConfig({
  name: "check",
  meta: { name: "check", description: "Check architecture rules" },
  args: {
    ...sourceArg,
    ...configArg,
    ...jsonArg,
    ...sarifArg,
    fix: {
      type: "boolean",
      description: "Apply auto-fixes to the source file",
    },
    "dry-run": {
      type: "boolean",
      description:
        "Show fixes without applying them (exits 1 if violations exist)",
    },
  },
  renderText: renderCheckText,
  sarifAdapter: checkSarifAdapter,
  execute: (ctx, config) => executeCheck(config, ctx.args),
});
