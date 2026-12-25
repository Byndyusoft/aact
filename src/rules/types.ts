import type { FormatSyntax } from "../formats/types";
import type { Model, SourceLocation } from "../model";
import type { AclOptions } from "./acl";
import type { AcyclicOptions } from "./acyclic";
import type { PlannedRelations } from "./lib/boundaryUtils";

/**
 * Secondary source anchor on a `Violation`. Lets rules surface
 * the *context* of the primary anchor — for `dbPerService` the
 * primary anchor is the DB declaration ("this DB has multiple
 * owners"), and `relatedLocations` carries each accessor edge
 * so the user / agent sees *who* the offending accessors are.
 * Maps natively to SARIF v2.1.0 §3.27.22
 * (`result.relatedLocations[]`); rendered in text mode as an
 * indented `↳ <message>: <file>:<line>:<col>` list.
 */
export interface RelatedLocation {
  readonly sourceLocation: SourceLocation;
  /** Short label describing what this location *is*, e.g.
   *  "accessor", "target", "in cycle", "external system". */
  readonly message?: string;
}

/**
 * A rule violation. `target` is the name of the offending node;
 * `targetKind` says whether to look it up in `model.elements` or
 * `model.boundaries`. Most rules fire on elements (acl, crud,
 * acyclic, stableDependencies, apiGateway, dbPerService); two
 * boundary-level rules (cohesion, commonReuse) set
 * `targetKind: "boundary"` so consumers don't have to guess which
 * lookup table to use.
 *
 * `sourceLocation` is the primary anchor — where the violation
 * conceptually lives (the offending edge for edge-based rules,
 * the offending element/boundary declaration for structural
 * rules). Optional but strongly recommended.
 *
 * `relatedLocations` carries secondary context anchors —
 * supporting evidence that helps the consumer understand and
 * fix the violation without re-reading the source. Optional.
 */
export interface Violation {
  readonly target: string;
  readonly targetKind: "element" | "boundary";
  readonly message: string;
  readonly sourceLocation?: SourceLocation;
  readonly relatedLocations?: readonly RelatedLocation[];
}

/**
 * A single source-code edit, expressed in terms of source ranges
 * (UTF-16 code-unit offsets — see `SourcePosition.offset`) from the
 * model's `SourceLocation`. The loader populates `SourceLocation` on
 * every Element / Boundary / Relation it emits; rules anchor edits on
 * those locations so the applier never has to guess what text to match.
 *
 * Four variants cover the full surface:
 *   - `replace`       — replace the characters covered by `range` with `content`
 *   - `remove`        — delete the characters covered by `range`
 *   - `insert-after`  — splice `content` immediately after `anchor.end.offset`
 *   - `insert-before` — splice `content` immediately before `anchor.start.offset`
 *
 * The applier is a pure string splicer (see `applyEdits`). It does not
 * interpret indentation, newlines, or comments — rules are responsible
 * for emitting `content` already framed (leading `\n`, trailing
 * whitespace, etc.) as required by the target format.
 *
 * Future-additive: more variants can be added to this union without
 * breaking plugins that ignore them; the applier returns a `conflicts`
 * list so unknown / overlapping edits surface as diagnostics rather
 * than silent drops.
 */
export type SourceEdit =
  | {
      readonly kind: "replace";
      readonly range: SourceLocation;
      readonly content: string;
    }
  | { readonly kind: "remove"; readonly range: SourceLocation }
  | {
      readonly kind: "insert-after";
      readonly anchor: SourceLocation;
      readonly content: string;
    }
  | {
      readonly kind: "insert-before";
      readonly anchor: SourceLocation;
      readonly content: string;
    };

export interface FixResult {
  /** Id of the rule that produced this fix — same value as the rule's
   *  `RuleDefinition.name` and the `ruleId` on its violations. */
  readonly ruleId: string;
  readonly description: string;
  readonly edits: readonly SourceEdit[];
}

/**
 * Bag-of-args passed to `RuleDefinition.fix`. Single object so future
 * inputs (raw source string, multi-file map, agent hooks) land as
 * additive optional fields without changing the call signature for
 * existing plugins.
 */
export interface FixContext<O = unknown> {
  readonly model: Model;
  readonly violations: readonly Violation[];
  readonly syntax: FormatSyntax;
  readonly options: O | undefined;
  /**
   * Relations other fixes in the same run have already decided to add,
   * shared across rules so their redirects don't close a cycle together.
   * The CLI passes one per `--fix` run; when absent, a rule keeps its own.
   */
  readonly plannedRelations?: PlannedRelations;
  /**
   * Relations other fixes in the same run remove (`from` → its removed
   * targets). A removed edge no longer closes a cycle, so a redirect it
   * used to block can land in the same run. Same lifetime as
   * `plannedRelations`.
   */
  readonly plannedRemovals?: PlannedRelations;
  /**
   * Text of a source file the model was loaded from (the `file` of a
   * `SourceLocation`), or `undefined` when it can't be read. Fixes that
   * edit part of an existing declaration — `FormatSyntax.addTags` —
   * need it; without it they withhold the fix.
   */
  readonly readSource?: (file: string) => string | undefined;
  /**
   * Position of a source offset in the text as it was read, included files
   * in place. An element has to be declared before a relation names it, so
   * fixes compare declarations of different files with it.
   */
  readonly readingOrder?: (file: string, offset: number) => number | undefined;
  /**
   * Lower-cased names the source declares, also of what is not in the model
   * (`FormatSyntax.identifiersDeclared`).
   */
  readonly declaredNames?: () => ReadonlySet<string>;
  /**
   * Options of other rules that are enabled, for a fix that must not trade
   * its violation for one of theirs. A rule that is off, or has no options,
   * is absent: its defaults apply.
   */
  readonly otherRules?: OtherRuleOptions;
}

export interface OtherRuleOptions {
  /** What closes a cycle: with `includeAsync`, `async` relations too. */
  readonly acyclic?: AcyclicOptions;
  /** What an ACL looks like. */
  readonly acl?: AclOptions;
}

/**
 * Function-type aliases — useful когда user пишет check / fix отдельно от
 * RuleDefinition объекта. Внутри RuleDefinition объявлены как методы
 * (bivariant): `RuleDefinition<MyOptions>` assignable to
 * `RuleDefinition<unknown>`, чтобы typed rules без cast'а попадали в
 * `customRules: readonly RuleDefinition[]`.
 */
export type CheckFn<O = unknown> = (
  model: Model,
  options?: O,
) => readonly Violation[];

export type FixFn<O = unknown> = (ctx: FixContext<O>) => readonly FixResult[];

/**
 * Short illustrative snippet — `good` shows the pattern the rule
 * accepts, `bad` shows what it fires on. Format-agnostic (PUML
 * works for both PUML and DSL audiences); `note` explains the
 * pattern in one sentence when the snippet alone isn't obvious.
 * Surfaced via `aact rule explain <name>`.
 */
export interface RuleExample {
  readonly label: "good" | "bad";
  readonly source: string;
  readonly note?: string;
}

/**
 * Validator for a rule's options: the part of the Standard Schema v1
 * interface (https://standardschema.dev) aact calls. Valibot, Zod 3.24+
 * and ArkType schemas implement it, so a rule can use any of them as is.
 */
export interface RuleOptionsSchema {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => RuleOptionsResult | Promise<RuleOptionsResult>;
  };
}

export type RuleOptionsResult =
  | { readonly value: unknown; readonly issues?: never }
  | { readonly issues: readonly RuleOptionsIssue[] };

export interface RuleOptionsIssue {
  readonly message: string;
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[];
}

export interface RuleDefinition<O = unknown> {
  readonly name: string;
  /** Human-readable one-liner — for CLI `rule list`, JSON envelopes,
   *  CHANGELOG entries. Kept short so it fits in a table row. */
  readonly description: string;
  /**
   * Why this rule exists — the architectural principle it
   * enforces, expressed in 1-3 paragraphs. Surfaced by
   * `aact rule explain`; agents use it as context when proposing
   * fixes. Plain prose, no markdown frills — the renderer adds
   * its own framing.
   */
  readonly rationale?: string;
  /**
   * Pairs of `good` / `bad` example snippets. Helps both human
   * readers and AI agents see the pattern in <10 lines without
   * opening the ADR document.
   */
  readonly examples?: readonly RuleExample[];
  /**
   * Path (relative to repo root) to a longer architectural
   * decision record. Resolved by `aact rule explain` to a
   * Cmd-clickable hyperlink. Optional — not every rule has a
   * formal ADR yet.
   */
  readonly adrPath?: string;
  /**
   * Schema of a custom rule's options. With it, aact rejects a wrong
   * `rules.<name>` entry when the config loads (exit code 2) and hands
   * `check` / `fix` the schema's output, defaults applied. `<name>: true`
   * passes no options, so the rule needs its own defaults too. Without a
   * schema the options reach the rule unchecked. Built-in rules don't need one:
   * the config schema covers them.
   */
  readonly optionsSchema?: RuleOptionsSchema;
  // Method syntax (не arrow property) — bivariant под strictFunctionTypes,
  // чтобы typed RuleDefinition<O> упаковывался в RuleDefinition[] arrays
  // (customRules, registry) без манипуляций.
  check(model: Model, options?: O): readonly Violation[];
  fix?(ctx: FixContext<O>): readonly FixResult[];
}

/**
 * Identity helper для inline RuleDefinition declaracий. Generic с `<const T>`
 * сохраняет literal type для всех полей — particularly `name`, что позволяет
 * defineConfig'у через mapped type вытащить literal rule name и propagate'нуть
 * autocomplete в `rules{}`.
 *
 * `T extends RuleDefinition` (constraint без widening через `extends`) валидирует
 * shape без потери literal'ов.
 *
 * Built-ins и custom rules используют один и тот же `RuleDefinition<O>` —
 * defineRule одинаково применим к обоим.
 */
export const defineRule: <const T extends RuleDefinition>(rule: T) => T = (
  rule,
) => rule;
