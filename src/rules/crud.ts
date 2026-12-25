import consola from "consola";

import type { FormatSyntax } from "../formats/types";
import type {
  Boundary,
  Element,
  Model,
  Relation,
  SourceLocation,
} from "../model";
import {
  allElements,
  boundaryEnd,
  getElement,
  nestingOf,
  targetOf,
} from "../model";
import type { PlannedRelations } from "./lib/boundaryUtils";
import {
  buildElementContextMap,
  createPlannedRelations,
  planRelation,
  resolveRedirectTarget,
} from "./lib/boundaryUtils";
import type { Caller } from "./lib/elementRoles";
import {
  containerOf,
  hasAnyTag,
  hasTag,
  isOwnDatabase,
  isOwnSoftware,
  ownCallers,
  ownDatabaseBehind,
  SERVICE_KINDS,
  storeBehind,
} from "./lib/elementRoles";
import type { RewiredRelations } from "./lib/fixText";
import {
  canRedirect,
  freeName,
  insertLinesAfter,
  insertLinesBefore,
  isNameable,
  isNameTaken,
  isSameName,
  namelessWarning,
  redirectRelation,
  siblingLabelled,
} from "./lib/fixText";
import {
  DEFAULT_RELAY_NAME_PATTERNS,
  DEFAULT_REPO_NAME_PATTERNS,
  matchesAnyName,
} from "./lib/namingPatterns";
import type { NamingConvention } from "./lib/namingUtils";
import {
  detectNamingConvention,
  joinName,
  splitScopedName,
} from "./lib/namingUtils";
import { isWithin } from "./lib/sourceOrder";
import type {
  FixContext,
  FixResult,
  RelatedLocation,
  RuleDefinition,
  SourceEdit,
  Violation,
} from "./types";

export interface CrudOptions {
  /**
   * Tags маркирующие repo/relay контейнеры (matched case-insensitively).
   * Default ["repo", "relay"]. With `relay` among them, containers named
   * `*_relay` / `*-relay` / `*Relay` count as relays too.
   */
  readonly repoTags?: readonly string[];
  /**
   * Picomatch globs (case-insensitive). Container counts as a repo
   * even without an explicit tag if its name matches any pattern.
   * Closes the legacy-archive use case where naming convention
   * (`*_repository`, `*Storage`) carries the intent that the project
   * never got around to expressing as explicit tags. Default covers
   * `*_repo`, `*_repository`, `*_storage`, `*_dao`, `*_store` and their
   * kebab-case and camelCase / PascalCase (`*Store`) variants.
   */
  readonly repoNamePatterns?: readonly string[];
}

const DEFAULT_REPO_TAGS: readonly string[] = ["repo", "relay"];

/** Outbox relay: reads its DB and publishes to a queue/topic. */
const RELAY_TAG = "relay";

/** A database that is one element. `--fix` does not touch one that is
 *  drawn with its tables. */
const isPlainDatabase = (model: Model, relation: Relation): boolean => {
  const target = targetOf(model, relation);
  return (
    isOwnDatabase(target) && ownDatabaseBehind(model, relation.to) === target
  );
};

/** What role detection reads: elements and boundaries have both. */
type Named = Pick<Element, "name" | "tags">;

/** Relay identity, when the configured role tags include `relay`: the
 *  `relay` tag or a `*_relay` / `*Relay` name. */
const isRelay = (element: Named, options: CrudOptions | undefined): boolean =>
  hasTag(options?.repoTags ?? DEFAULT_REPO_TAGS, RELAY_TAG) &&
  (hasTag(element.tags, RELAY_TAG) ||
    matchesAnyName(element.name, DEFAULT_RELAY_NAME_PATTERNS));

/**
 * Dependencies a repo must not have: anything but a database — except
 * that a relay may publish to a queue (the transactional-outbox relay
 * pattern: read the outbox table, push to the broker).
 */
const forbiddenRepoRelations = (
  repo: Caller,
  model: Model,
  options: CrudOptions | undefined,
): readonly Relation[] => {
  const relay = plays(repo, (e) => isRelay(e, options));
  const own =
    repo.container && isRepo(repo.container, options)
      ? nestingOf(model).elementsIn(repo.container)
      : [];
  return repo.relations.filter((r) => {
    // Components of one repo work together.
    if (own.some((e) => e.name === r.to)) return false;
    if (storeBehind(model, r.to, "database")) return false;
    const element = getElement(model, r.to);
    const end =
      (element && containerOf(model, element)) ??
      element ??
      boundaryEnd(model, r.to);
    if (end && isNamed(end, STORE_WORDS)) return false;
    return !(
      relay &&
      (storeBehind(model, r.to, "queue") || (end && isNamed(end, QUEUE_WORDS)))
    );
  });
};

/** Whether the caller, or the container it is a component of, has a role. */
const plays = (caller: Caller, hasRole: (e: Named) => boolean): boolean =>
  hasRole(caller) ||
  (caller.container !== undefined && hasRole(caller.container));

/**
 * Stores that neither a kind nor a technology tells, by the last word of
 * the name: `Orders storage` is one, `Cache warmer` is a service.
 */
const STORE_WORDS = /(?:^|[^a-z])(?:db|database|storage|store|cache)$/i;
const QUEUE_WORDS = /(?:^|[^a-z])(?:queue|topic)$/i;

const isNamed = (node: Element | Boundary, words: RegExp): boolean =>
  !node.technology &&
  [node.name, node.label, ...node.tags].some((text) =>
    // `ordersDb` ends with the word `Db`.
    words.test(text.trim().replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")),
  );

/** Explicit repo/relay tag (case-insensitive). */
const hasRepoTag = (
  element: Named,
  options: CrudOptions | undefined,
): boolean => hasAnyTag(element.tags, options?.repoTags ?? DEFAULT_REPO_TAGS);

/** Repo identity: explicit tag OR name-convention match. Used by both
 *  check (to decide whether direct-db access from `c` is allowed) and
 *  fix (to spot an existing repo by name when offering to rewire). */
const isRepo = (element: Named, options: CrudOptions | undefined): boolean =>
  hasRepoTag(element, options) ||
  isRelay(element, options) ||
  matchesAnyName(
    element.name,
    options?.repoNamePatterns ?? DEFAULT_REPO_NAME_PATTERNS,
  );

/** The tag that says "repo" under the configured options. A relay is no API
 *  for others, so its tag is only for when there is no other. */
const canonicalRepoTag = (
  options: CrudOptions | undefined,
): string | undefined => {
  const tags = options?.repoTags ?? DEFAULT_REPO_TAGS;
  return tags.find((tag) => tag.toLowerCase() !== RELAY_TAG) ?? tags.at(0);
};

/** A repo, or a component of one. */
const isPartOfRepo = (
  model: Model,
  element: Element,
  options: CrudOptions | undefined,
): boolean => {
  const container = containerOf(model, element);
  return (
    isRepo(element, options) ||
    (container !== undefined && isRepo(container, options))
  );
};

/** Distinct values, first occurrence order. */
const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

/** Related locations: the declaration of each named element, labelled. */
const declarationsOf = (
  model: Model,
  names: readonly string[],
  label: string,
): RelatedLocation[] =>
  names.flatMap((name) => {
    const location = (getElement(model, name) ?? model.boundaries[name])
      ?.sourceLocation;
    return location
      ? [{ sourceLocation: location, message: `${label}: ${name}` }]
      : [];
  });

const stripDbWord = (name: string): string => {
  const lower = name.toLowerCase();
  for (const suffix of [
    "_database",
    "-database",
    "database",
    "_db",
    "-db",
    "db",
  ]) {
    if (lower.endsWith(suffix)) return name.slice(0, -suffix.length);
  }
  return name;
};

// Under Structurizr `!identifiers hierarchical` the DB is `shop.ordersDb`:
// derive from the last segment and keep the scope prefix, so the new repo
// is `shop.ordersRepo` (declared as `ordersRepo` next to the DB).
const deriveRepoName = (
  dbName: string,
  convention: NamingConvention,
): string => {
  const { scope, local } = splitScopedName(dbName);
  const base = stripDbWord(local);
  return scope + joinName(base || local, "repo", convention);
};

const deriveRepoLabel = (dbName: string): string => {
  const { local } = splitScopedName(dbName);
  const base = stripDbWord(local);
  const word = base || local;
  return (
    word.charAt(0).toUpperCase() + word.slice(1).replaceAll("_", " ") + " Repo"
  );
};

/**
 * Edits that tag `element` in place, keeping the rest of its declaration
 * (nested relationships, properties) intact. `undefined` when the format
 * or the caller can't provide that.
 */
const tagInPlace = (
  element: Element,
  tag: string,
  syntax: FormatSyntax,
  readSource: FixContext["readSource"],
): SourceEdit[] | undefined => {
  const file = element.sourceLocation?.file;
  const source = file === undefined ? undefined : readSource?.(file);
  if (source === undefined || !syntax.addTags) return undefined;
  return syntax
    .addTags(element, [tag], source)
    ?.map((e) => ({ kind: "replace", range: e.range, content: e.content }));
};

/** State one `crud` fix pass shares across its violations. */
interface CrudFixRun {
  readonly ctx: FixContext<CrudOptions>;
  readonly model: Model;
  readonly syntax: FormatSyntax;
  readonly options: CrudOptions | undefined;
  readonly convention: NamingConvention;
  readonly planned: PlannedRelations;
  readonly rewired: RewiredRelations;
  readonly removed: PlannedRelations;
  readonly readSource: FixContext["readSource"];
  readonly elementBoundaryMap: Map<string, Boundary>;
  /**
   * DB name → repo this run creates for it. Every fix that calls the repo
   * carries its declaration: the CLI keeps one copy and applies the others
   * only together with it.
   */
  readonly createdRepos: Map<
    string,
    { readonly name: string; readonly declaration: readonly SourceEdit[] }
  >;
  /** DBs that get a new repo somewhere in this run. */
  readonly pendingRepos: ReadonlySet<string>;
  /** DB name → existing repos reaching it, tagged ones first. */
  readonly reposByDb: ReadonlyMap<string, readonly Element[]>;
}

const isCrossBoundary = (
  run: Pick<CrudFixRun, "elementBoundaryMap">,
  accessor: Element,
  db: Element,
): boolean => {
  const accessorBoundary = run.elementBoundaryMap.get(accessor.name);
  const dbBoundary = run.elementBoundaryMap.get(db.name);
  return (
    accessorBoundary !== undefined &&
    dbBoundary !== undefined &&
    accessorBoundary !== dbBoundary
  );
};

/**
 * Existing repos per database: tagged repos first, then ones recognised
 * by name. Never a relay — it only reads the outbox to publish events, it
 * is not the API other services fetch and save through. Built once per
 * fix run so looking a repo up is O(1) per accessor edge.
 */
const indexReposByDb = (
  model: Model,
  options: CrudOptions | undefined,
): Map<string, Element[]> => {
  const tagged = new Map<string, Element[]>();
  const named = new Map<string, Element[]>();
  for (const c of allElements(model)) {
    if (!isOwnSoftware(c) || !isRepo(c, options) || isRelay(c, options))
      continue;
    const into = hasRepoTag(c, options) ? tagged : named;
    for (const db of new Set(c.relations.map((r) => r.to))) {
      const list = into.get(db) ?? [];
      list.push(c);
      into.set(db, list);
    }
  }
  for (const [db, repos] of named) {
    tagged.set(db, [...(tagged.get(db) ?? []), ...repos]);
  }
  return tagged;
};

/**
 * What to call a new repo for `db`, or why there can't be one: it has to
 * count as a repo, and the format has to accept the name.
 */
const nameNewRepo = (
  db: Element,
  {
    ctx,
    model,
    options,
    convention,
    createdRepos,
  }: Omit<CrudFixRun, "pendingRepos">,
): { readonly name: string } | { readonly problem: string } => {
  const wanted = deriveRepoName(db.name, convention);
  if (
    isNameTaken(model, wanted) ||
    [...createdRepos.values()].some((r) => isSameName(r.name, wanted, ctx))
  ) {
    return { problem: `"${wanted}" already exists` };
  }
  const label = deriveRepoLabel(db.name);
  const namesake = siblingLabelled(label, db.name, ctx);
  if (namesake !== undefined) {
    return {
      problem: `"${namesake}" next to it is already called "${label}"; use that one, or rename it and re-run`,
    };
  }
  const name = freeName(wanted, convention, ctx);
  if (
    canonicalRepoTag(options) === undefined &&
    !isRepo({ name, tags: [] }, options)
  ) {
    return {
      problem: `repoTags is empty and "${name}" matches none of repoNamePatterns, so it would not count as a repo; add one by hand`,
    };
  }
  return { name };
};

/** An existing repo for `db` other than `accessor` itself. */
const findExistingRepo = (
  run: Pick<CrudFixRun, "reposByDb">,
  accessor: Element,
  db: Element,
): Element | undefined =>
  run.reposByDb.get(db.name)?.find((c) => c !== accessor);

/** A repo for `db` drawn with its components, so a boundary. */
const findRepoBoundary = (
  model: Model,
  db: Element,
  options: CrudOptions | undefined,
): Boundary | undefined =>
  Object.values(model.boundaries).find(
    (b) =>
      isRepo(b, options) &&
      !isRelay(b, options) &&
      [b, ...nestingOf(model).elementsIn(b)].some((e) =>
        e.relations?.some((r) => r.to === db.name),
      ),
  );

/**
 * DBs that this run fronts with a new repo: a same-context accessor reaches
 * one directly and no repo exists yet. Known up front so a cross-context
 * accessor of the same DB can be routed to that context's API whichever
 * violation comes first.
 */
const dbsGettingNewRepo = (
  run: Omit<CrudFixRun, "pendingRepos">,
  accessors: readonly Element[],
): Set<string> => {
  const out = new Set<string>();
  for (const accessor of accessors) {
    for (const rel of accessor.relations) {
      const db = targetOf(run.model, rel);
      if (!isOwnDatabase(db) || !isPlainDatabase(run.model, rel)) continue;
      if (!db.sourceLocation || !rel.sourceLocation) continue;
      if (isCrossBoundary(run, accessor, db)) continue;
      if (findExistingRepo(run, accessor, db)) continue;
      if (findRepoBoundary(run.model, db, run.options)) continue;
      if ("problem" in nameNewRepo(db, run)) continue;
      if (!isNameable(db, run.ctx)) continue;
      out.add(db.name);
    }
  }
  return out;
};

/** Whether a relation to `db` is written inside its own declaration. */
const isReachedFromInside = (
  { model, ctx }: Pick<CrudFixRun, "model" | "ctx">,
  db: Element,
  at: SourceLocation,
): boolean =>
  allElements(model).some((e) =>
    e.relations.some(
      (r) =>
        r.to === db.name &&
        r.sourceLocation !== undefined &&
        isWithin(r.sourceLocation, at, ctx.readingOrder),
    ),
  );

const fixNonRepoAccessesDb = (
  accessor: Element,
  run: CrudFixRun,
): FixResult | undefined => {
  const { model, syntax, options, readSource } = run;
  const repoTag = canonicalRepoTag(options);
  const isOwner = (e: Element): boolean => isPartOfRepo(model, e, options);
  const dbRels = accessor.relations.filter((r) => isPlainDatabase(model, r));
  for (const rel of accessor.relations) {
    const db = ownDatabaseBehind(model, rel.to);
    if (!db || isPlainDatabase(model, rel)) continue;
    if (db.name === containerOf(model, accessor)?.name) continue;
    consola.warn(
      `fix crud: ${db.name} is described with what is inside it — add a repo for "${accessor.name}" manually`,
    );
  }
  // What each rewired DB edge now goes through — for the fix description,
  // which has to name the real target (a repo, or another context's API).
  const routes: string[] = [];
  // DBs whose new repo this very fix already declares.
  const declared = new Set<string>();

  const reroute = (
    rel: Relation & { readonly sourceLocation: SourceLocation },
    to: Element | string,
  ): SourceEdit[] => redirectRelation(rel, accessor, to, run.rewired, run.ctx);

  const edits: SourceEdit[] = dbRels.flatMap((rel): SourceEdit[] => {
    const db = targetOf(model, rel);
    if (!db) return [];
    if (!rel.sourceLocation) return [];
    const located = { ...rel, sourceLocation: rel.sourceLocation };

    // Find any existing repo for `db` — including one identified by
    // name convention (e.g. `user_repository` in a legacy archive
    // without explicit `repo` tags). Per Safin's feedback: prefer
    // re-using an existing container over creating a new one.
    const existingRepo = findExistingRepo(run, accessor, db);

    if (existingRepo) {
      const redirectTarget = resolveRedirectTarget(
        accessor,
        db,
        existingRepo,
        isOwner,
        model,
        run.elementBoundaryMap,
        "crud",
        run.planned,
        run.removed,
        (e) => isNameable(e, run.ctx),
        run.ctx.otherRules,
      );
      if (!redirectTarget) return [];
      if (!canRedirect("crud", located, accessor, redirectTarget, run.ctx))
        return [];
      // A repo known only by its name gets the canonical tag as well, in
      // place: regenerating the whole declaration would drop what the
      // model doesn't carry (DSL nested relationships). The name is enough
      // when the config has no tag for a repo that is not a relay.
      const isTagMissing =
        repoTag !== undefined &&
        repoTag.toLowerCase() !== RELAY_TAG &&
        !hasRepoTag(existingRepo, options);
      let tagEdits: SourceEdit[] = [];
      if (isTagMissing) {
        const edits = tagInPlace(existingRepo, repoTag, syntax, readSource);
        if (!edits) {
          consola.warn(
            `fix crud: cannot tag "${existingRepo.name}" as ${repoTag} in place — route ${accessor.name} through it manually`,
          );
          return [];
        }
        tagEdits = edits;
      }
      planRelation(run.planned, accessor.name, redirectTarget.name);
      routes.push(`${db.name} via ${redirectTarget.name}`);
      return [...tagEdits, ...reroute(located, redirectTarget)];
    }

    // A repo drawn with its components is a boundary: adding a second repo
    // next to it would be wrong, and there is no single element to call.
    const repoContainer = findRepoBoundary(model, db, options);
    if (repoContainer) {
      consola.warn(
        `fix crud: "${repoContainer.name}" already fronts "${db.name}" and has components inside — point "${accessor.name}" at it manually`,
      );
      return [];
    }

    if (isCrossBoundary(run, accessor, db)) {
      // No repo yet, but this run adds one inside the DB's context: the
      // cross-context accessor then calls that context's API.
      if (run.pendingRepos.has(db.name)) {
        const redirectTarget = resolveRedirectTarget(
          accessor,
          db,
          undefined,
          isOwner,
          model,
          run.elementBoundaryMap,
          "crud",
          run.planned,
          run.removed,
          (e) => isNameable(e, run.ctx),
          run.ctx.otherRules,
        );
        if (!redirectTarget) return [];
        if (!canRedirect("crud", located, accessor, redirectTarget, run.ctx))
          return [];
        planRelation(run.planned, accessor.name, redirectTarget.name);
        routes.push(`${db.name} via ${redirectTarget.name}`);
        return reroute(located, redirectTarget);
      }
      consola.warn(
        `fix crud: "${accessor.name}" accesses "${db.name}" cross-boundary with no existing repo — fix manually`,
      );
      return [];
    }

    if (!canRedirect("crud", located, accessor, db.name, run.ctx)) return [];

    // A repo another accessor's fix declares in this run: just use it.
    const created = run.createdRepos.get(db.name);
    if (created !== undefined) {
      routes.push(`${db.name} via new repo ${created.name}`);
      const isDeclared = declared.has(db.name);
      declared.add(db.name);
      return [
        ...(isDeclared ? [] : created.declaration),
        ...reroute(located, created.name),
      ];
    }

    const repo = nameNewRepo(db, run);
    if ("problem" in repo) {
      consola.warn(
        `fix crud: cannot create repo for "${db.name}" — ${repo.problem}`,
      );
      return [];
    }
    const repoName = repo.name;

    if (!db.sourceLocation) return [];
    if (!isNameable(db, run.ctx)) {
      consola.warn(`fix crud: ${namelessWarning(db.label)}`);
      return [];
    }

    const repoDecl = syntax.containerDecl({
      name: repoName,
      label: deriveRepoLabel(db.name),
      // Same C4 level as the DB it fronts: a repo next to a ComponentDb
      // is a Component.
      kind: db.kind.startsWith("Component") ? "Component" : "Container",
      external: false,
      description: "",
      tags: [repoTag ?? "repo"],
      relations: [],
    });
    // The DB protocol moves to repo → db; the label keeps saying what
    // the access was for.
    const hopDecl = syntax.relationDecl(repoName, db.name, {
      description: rel.description,
      technology: rel.technology,
    });
    // One block right after the DB; the offending direct edge is replaced
    // in place. Where such an edge stands inside the DB (`api -> this`), the
    // repo it will name has to be declared before.
    const declaration = isReachedFromInside(run, db, db.sourceLocation)
      ? [
          insertLinesBefore(db.sourceLocation, [repoDecl], readSource),
          insertLinesAfter(db.sourceLocation, [hopDecl], readSource),
        ]
      : [insertLinesAfter(db.sourceLocation, [repoDecl, hopDecl], readSource)];
    run.createdRepos.set(db.name, { name: repoName, declaration });
    declared.add(db.name);
    routes.push(`${db.name} via new repo ${repoName}`);
    return [
      ...declaration,
      // accessor → repo is a service call whose protocol the model
      // doesn't know yet.
      ...reroute(located, repoName),
    ];
  });

  if (edits.length === 0) return undefined;

  return {
    ruleId: "crud",
    description: `Route ${accessor.name} → ${unique(routes).join(", ")}`,
    edits,
  };
};

/**
 * Database per CRUD-service: containers без repo-tag не должны напрямую
 * обращаться к databases. Доступ через repo/relay прокси. Repo-контейнеры
 * наоборот должны только базы трогать (no external deps). Only our own
 * software and databases are checked: a Person or an external system
 * reaching a database, or a service reading an external database, is not
 * a CRUD-service question. A repo with non-database dependencies is
 * reported without a fix — deleting the dependency would lose a fact
 * about the architecture, and where it belongs is a design decision.
 */
export const crudRule: RuleDefinition<CrudOptions> = {
  name: "crud",
  description:
    "Direct database access only through repo/relay containers; repos must access databases only",
  rationale:
    "Mixing business logic with raw SQL or storage calls couples a domain service to its persistence schema and makes both harder to evolve. Funnelling data access through a dedicated repo/relay container standardises the API surface (one CRUD endpoint per data store), lets the DB owner optimise indexes and query patterns for a known shape, and lines up with the Single Responsibility and Common Closure principles — services hold logic, repos hold persistence. A repo may front more than one store (a database and its cache); single ownership of each database is what dbPerService checks. Only our own services and databases are checked — a person or an external system reaching a database is outside this rule. A repo's non-database dependency is reported without an auto-fix: where it belongs is a design decision.",
  examples: [
    {
      label: "bad",
      source: `Container(orders, "Orders", "domain logic")
ContainerDb(orders_db, "Orders DB", "PostgreSQL")
Rel(orders, orders_db, "SQL")`,
      note: "`orders` has no repo tag and reaches the DB directly.",
    },
    {
      label: "good",
      source: `Container(orders, "Orders", "domain logic")
Container(orders_repo, "Orders Repo", $tags="repo")
ContainerDb(orders_db, "Orders DB", "PostgreSQL")
Rel(orders, orders_repo, "fetches/saves")
Rel(orders_repo, orders_db, "SQL")`,
    },
  ],
  adrPath: "ADRs/Database per CRUD-service.md",

  check(model, options) {
    const violations: Violation[] = [];

    for (const element of ownCallers(model, SERVICE_KINDS)) {
      const dbRelations = element.relations.filter((r) => {
        const db = ownDatabaseBehind(model, r.to);
        // The tables of one database may refer to each other.
        return db !== undefined && db.name !== element.container?.name;
      });
      const isRepoContainer = plays(element, (e) => isRepo(e, options));
      // A container whose relation doesn't say which component makes the
      // call may well go through the repository it contains.
      const hasRepoInside = element.inside.some((e) => isRepo(e, options));

      if (!isRepoContainer && !hasRepoInside && dbRelations.length > 0) {
        // Anchor on the first direct-db edge — lint-style click jumps
        // to the `Rel(...)` that broke the rule. Related anchors list
        // every DB this element directly touches.
        const firstEdge = dbRelations[0];
        const dbNames = unique(dbRelations.map((r) => r.to));
        const related = declarationsOf(model, dbNames, "database");
        violations.push({
          target: element.name,
          targetKind: element.targetKind,
          message: `directly accesses database ${dbNames.join(", ")} — add a repo or relay`,
          ...(firstEdge.sourceLocation
            ? { sourceLocation: firstEdge.sourceLocation }
            : {}),
          ...(related.length > 0 ? { relatedLocations: related } : {}),
        });
      }

      const nonDbRels = isRepoContainer
        ? forbiddenRepoRelations(element, model, options)
        : [];
      if (nonDbRels.length > 0) {
        const nonDbNames = unique(nonDbRels.map((r) => r.to));
        const nonDbTargets = nonDbNames.join(", ");
        const firstEdge = nonDbRels[0];
        const related = declarationsOf(model, nonDbNames, "non-db dependency");
        violations.push({
          target: element.name,
          targetKind: element.targetKind,
          message: `repo has non-database dependencies: ${nonDbTargets} — repos should only access databases`,
          ...(firstEdge.sourceLocation
            ? { sourceLocation: firstEdge.sourceLocation }
            : {}),
          ...(related.length > 0 ? { relatedLocations: related } : {}),
        });
      }
    }

    return violations;
  },

  fix(ctx) {
    const { model, violations, syntax, options } = ctx;
    const convention = detectNamingConvention(model);
    const removed = ctx.plannedRemovals ?? createPlannedRelations();

    const elements = violations.flatMap((v) => {
      const element = getElement(model, v.target);
      return element ? [element] : [];
    });
    for (const { target } of violations) {
      const container = getElement(model, target)
        ? undefined
        : model.boundaries[target];
      if (!container || isRepo(container, options)) continue;
      consola.warn(
        `fix crud: "${target}" reaches a database without naming the component that does — name it, or fix manually`,
      );
    }
    // A repo's non-database dependencies get no fix: removing them would
    // drop architecture facts, and moving them is a design decision.
    const accessors = elements.filter((e) => !isPartOfRepo(model, e, options));

    const byElement = new Map<Element, FixResult>();

    const base = {
      model,
      syntax,
      options,
      convention,
      planned: ctx.plannedRelations ?? createPlannedRelations(),
      removed,
      readSource: ctx.readSource,
      elementBoundaryMap: buildElementContextMap(model),
      reposByDb: indexReposByDb(model, options),
      createdRepos: new Map(),
      rewired: new Map(),
      ctx,
    };
    const run: CrudFixRun = {
      ...base,
      pendingRepos: dbsGettingNewRepo(base, accessors),
    };
    for (const accessor of accessors) {
      const fix = fixNonRepoAccessesDb(accessor, run);
      if (fix) byElement.set(accessor, fix);
    }

    // Report in violation order, whatever order they were computed in.
    return elements.flatMap((e) => {
      const fix = byElement.get(e);
      return fix ? [fix] : [];
    });
  },
};
