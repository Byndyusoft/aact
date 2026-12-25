import type { GenericSchema } from "valibot";

import type { Element, Model, ModelIssue, SourceLocation } from "../model";

/**
 * Capability-based Format API. Один Format interface, capabilities
 * (load / generate / fix) — optional. Каждый формат self-describes что
 * support'ит. CLI и users-as-library narrowing через type guards.
 *
 * Долгосрочно (десятилетия): новые capabilities добавляются как optional
 * methods в существующем interface, не как новые типы. Никаких
 * "SourceFormat vs ArtifactFormat" junk types под комбинации фич.
 */

/**
 * Format-specific content builders used by rule `fix` functions.
 * Range-based fix engine anchors edits on `SourceLocation` source
 * ranges, so the syntax helper only emits *new* content (containers
 * / relations) — pattern matching is no longer needed. Future
 * builders (boundaryDecl, propertyDecl, …) plug in as additive
 * optional methods without breaking plugins.
 */
export interface FormatSyntax {
  /** Serialize the complete Container being inserted or replaced by a fix.
   * Taking the Model element rather than a few positional fields prevents a
   * re-declaration from silently dropping description, technology, links, or
   * user properties. */
  containerDecl(element: Element): string;
  /**
   * Build a relation declaration. `opts` carries the relation's
   * payload (description / technology / tags) — kept as an object so
   * callers don't have to pass `undefined` placeholders to skip a
   * field, and so future relation attributes (sprite, link, async
   * marker) can land as additive optional keys without breaking
   * plugins. Maps cleanly to both C4-PUML positional slots
   * (`Rel(from, to, label, techn, …)`) and Structurizr DSL
   * (`from -> to "description" "technology"`).
   */
  relationDecl(from: string, to: string, opts?: RelationDeclOptions): string;
  /**
   * Edits that add `tags` to an element's existing declaration in place,
   * leaving the rest of it (nested relationships, properties, other
   * arguments) untouched. `source` is the full text of
   * `element.sourceLocation.file`. Returns `undefined` when the
   * declaration can't be edited safely — the caller withholds its fix.
   */
  addTags?(
    element: Element,
    tags: readonly string[],
    source: string,
  ): readonly TextEdit[] | undefined;
  /**
   * Adapt `decl` — built by `relationDecl` — to the form of `original`, the
   * declaration text it replaces, so a fix that rewires a relation changes
   * its endpoints, not its presentation: a C4-PUML layout macro (`Rel_U`,
   * `Rel_Neighbor`, `BiRel`…) stays, a Structurizr nested `-> target` keeps
   * its implicit source when `sameSource`. Without it the plain `decl` is
   * written.
   */
  restyleRelation?(decl: string, original: string, sameSource: boolean): string;
  /**
   * Rewrite the relation declaration `original` in place from `before` to
   * `after`, touching only the parts that change — an endpoint, the
   * description, the technology — so everything else the author wrote
   * (links, sprites, extra arguments, an identifier, a properties block)
   * survives. A bidirectional declaration becomes one-way unless
   * `after.keepBidirectional`. Returns `undefined` when the declaration
   * can't be edited that way; the caller then falls back to
   * `relationDecl` + `restyleRelation`.
   */
  rewriteRelation?(
    original: string,
    before: RelationState,
    after: RelationState & { readonly keepBidirectional?: boolean },
  ): string | undefined;
  /**
   * Whether other declarations can refer to `element`. A Structurizr
   * `container "Orders DB"` without an identifier can't be named outside
   * its own block; a fix that would have to is withheld. `source` is the
   * full text of `element.sourceLocation.file`. Absent: always.
   */
  canReference?(
    element: Pick<Element, "sourceLocation">,
    source: string,
  ): boolean;
  /**
   * Relations that `source` refers to by their ends and that have to exist
   * in the model: steps of a Structurizr `dynamic` view, `a -/> b`,
   * `!relationships "a -> b"` (an end may be `*`). A fix that rewires
   * one of them would break the view, so it is withheld.
   */
  relationsInViews?(
    source: string,
  ): readonly { readonly from: string; readonly to: string }[];
  /**
   * A relation between nested elements also stands for one between their
   * parents, and the format rejects another there with the same
   * description (Structurizr's implied relationships).
   */
  readonly impliesParentRelations?: boolean;
  /** The name a relation declaration gives itself (`r1 = a -> b`). */
  relationIdentifier?(original: string): string | undefined;
  /**
   * Lower-cased words of `source` that may refer to a relation by that
   * name, its own declaration not counted. Such a relation is not rewired:
   * what refers to it would break or show something else.
   */
  identifiersUsed?(source: string): ReadonlySet<string>;
  /**
   * Lower-cased names `source` declares, also of what is not in the Model
   * (groups, relations, deployment nodes): a new element can't have one of
   * them. Absent: only names of elements and boundaries are taken.
   */
  identifiersDeclared?(source: string): ReadonlySet<string>;
}

/** What `rewriteRelation` compares: a relation's endpoints and labels. */
export interface RelationState {
  readonly from: string;
  readonly to: string;
  readonly description?: string;
  readonly technology?: string;
  readonly tags?: readonly string[];
}

/**
 * Replace the text covered by `range` with `content`. A zero-width
 * range is an insertion. Rules turn these into `replace` SourceEdits.
 */
export interface TextEdit {
  readonly range: SourceLocation;
  readonly content: string;
}

export interface RelationDeclOptions {
  readonly description?: string;
  readonly technology?: string;
  /**
   * Relation tags; each format joins them with its own separator. A plain
   * string is still accepted (pre-3.2.0 callers) and written as-is.
   */
  readonly tags?: string | readonly string[];
  /**
   * Also the reverse edge `to → from` (C4-PUML `BiRel`; Structurizr, which
   * has no bidirectional form, gets a second relationship).
   */
  readonly bidirectional?: boolean;
}

export interface FixCapability {
  readonly syntax: FormatSyntax;
}

/**
 * Сериализованный output генератора. Single-file output (PlantUML/Mermaid/
 * Compose) — массив из одного `GeneratedFile`. Multi-file (k8s manifests
 * per service) — несколько. Один shape, CLI iterate'ит без discriminated
 * dispatch'а.
 */
interface GeneratedFile {
  readonly path: string;
  readonly content: string;
}

/**
 * Something in the Model the generator could not represent in its target
 * format (a C4 concept the format has no counterpart for). Generation
 * still succeeds; the caller decides whether to surface it.
 */
export interface GenerateIssue {
  /** Format name (`"compose"`, …). */
  readonly source: string;
  /** Sub-classification within the format, e.g. `"external-elements-dropped"`. */
  readonly code: string;
  readonly message: string;
  /** What was left out: element / boundary names, or `from -> to` relations. */
  readonly subjects: readonly string[];
}

export interface FormatOutput {
  readonly files: readonly GeneratedFile[];
  /** Model content the output does not represent. Absent or empty when the
   *  output covers the whole Model. */
  readonly issues?: readonly GenerateIssue[];
}

/** A deterministic generation failure that the CLI can expose as a
 * user-actionable diagnostic instead of an internal error. */
export class FormatGenerationError extends Error {
  constructor(
    message: string,
    readonly context: Readonly<Record<string, string>>,
  ) {
    super(message);
    this.name = "FormatGenerationError";
  }
}

/**
 * Результат load'а — Model + diagnostics. Loader заполняет `issues` через
 * buildModel (duplicate names, dangling refs, etc.) + post-build
 * validateModel. CLI решает severity (warn / fail), users-as-library
 * могут игнорировать или экспозить пользователю.
 */
export interface LoadResult {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
  /** Optional files (Compose `.env`) that were looked for and are not
   *  there. No reason for a warning, but `diff` fetches them when it
   *  loads a git ref. */
  readonly absentFiles?: readonly string[];
  /** The text the model was read from, in reading order: an included file
   *  stands where its `!include` is. Tells which declaration comes first
   *  when they are in different files, and which files there are. */
  readonly sources?: readonly SourceSpan[];
  /** Relations a selector picks by their ends (Structurizr
   *  `!relationships "web->db"`). A fix leaves them where they are. */
  readonly selectedRelations?: readonly RelationEnds[];
}

export interface RelationEnds {
  readonly from: string;
  readonly to: string;
}

/** Characters `start` to `end` of a file. */
export interface SourceSpan {
  readonly file: string;
  readonly start: number;
  readonly end: number;
}

/**
 * What files would say, by resolved absolute path: `check --dry-run` loads
 * its plan without writing it. A loader reads such a file from here instead
 * of the disk; one that ignores this stays valid.
 */
export type PlannedTexts = Pick<ReadonlyMap<string, string>, "get">;

/**
 * Format — единственный contract для всех C4-as-code форматов и IaC
 * artefactов. Capabilities опциональны:
 *  - PlantUML / Mermaid / Structurizr: load + generate + fix
 *  - Kubernetes / Compose: load + generate (no fix — IaC не authored руками)
 *  - model-json: load + generate (no fix — JSON не имеет meaningful
 *    range semantics for C4 edits; для авторской работы PUML/DSL,
 *    JSON это snapshot / LLM-input / cross-tool exchange surface)
 *  - Hypothetical write-only: только generate
 *  - Hypothetical read-only: только load
 *
 * `name` — уникальный идентификатор в Format registry (config.source.type).
 * `defaultPattern` — glob (или массив globs) для CLI `init` шаблонов и
 * автодетекта по path. Compose шипится с `["compose.yaml",
 * "compose.yml", "docker-compose.yaml", "docker-compose.yml"]` —
 * Compose Spec разрешает все 4 канонических имени, и в реальных
 * репах ещё много `docker-compose.*` legacy. Формат с единственным
 * каноническим именем (PlantUML / Structurizr / model-json)
 * объявляет просто строку.
 *
 * Structurizr fix всегда пишет обратно в `source.path` (DSL).
 * JSON-source отрезан guard'ом в `check.ts` — JSON это read-only
 * artifact, authoring через DSL.
 */
export interface Format {
  readonly name: string;
  readonly defaultPattern?: string | readonly string[];
  /**
   * valibot-схема для `AactConfig.source.options` этого формата.
   * `loadConfig` валидирует опции ею сразу после резолва `source.type`
   * — опечатка в ключе падает как `config.invalidSchema`, а не молча
   * игнорируется loader'ом. Формат без схемы опций не принимает.
   */
  readonly loadOptionsSchema?: GenericSchema;
  /**
   * `options` — per-Format escape hatch. Каждый Format типизирует свою
   * options shape в собственном модуле; формат, которому опции не нужны,
   * просто игнорирует параметр. Проводка опций разная по capability:
   *   - `load`     ← `AactConfig.source.options` (discriminated by `source.type`)
   *   - `generate` ← `AactConfig.generate.<format>` (соответствующий срез)
   */
  load?(
    path: string,
    options?: unknown,
    texts?: PlannedTexts,
  ): Promise<LoadResult>;
  generate?(model: Model, options?: unknown): FormatOutput;
  fix?: FixCapability;
}

/** Format с гарантированным load — после canLoad narrow. */
export type LoadableFormat = Format & { load: NonNullable<Format["load"]> };

/** Format с гарантированным generate — после canGenerate narrow. */
export type GeneratableFormat = Format & {
  generate: NonNullable<Format["generate"]>;
};

/** Format с гарантированным fix — после canFix narrow. */
export type FixableFormat = Format & { fix: NonNullable<Format["fix"]> };

export const canLoad = (f: Format): f is LoadableFormat => f.load !== undefined;

export const canGenerate = (f: Format): f is GeneratableFormat =>
  f.generate !== undefined;

export const canFix = (f: Format): f is FixableFormat => f.fix !== undefined;
