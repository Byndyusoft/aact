import consola from "consola";

import type { FormatSyntax } from "../formats/types";
import type {
  Boundary,
  Element,
  Model,
  Relation,
  SourceLocation,
} from "../model";
import { allElements, getElement, isDatabaseElement, targetOf } from "../model";
import type { PlannedRelations } from "./lib/boundaryUtils";
import {
  buildElementBoundaryMap,
  createPlannedRelations,
  planRelation,
  resolveRedirectTarget,
} from "./lib/boundaryUtils";
import { insertLinesAfter, replaceRelation } from "./lib/fixText";
import {
  DEFAULT_REPO_NAME_PATTERNS,
  matchesAnyName,
} from "./lib/namingPatterns";
import type { NamingConvention } from "./lib/namingUtils";
import {
  detectNamingConvention,
  joinName,
  splitScopedName,
} from "./lib/namingUtils";
import type {
  FixContext,
  FixResult,
  RelatedLocation,
  RuleDefinition,
  SourceEdit,
  Violation,
} from "./types";

export interface CrudOptions {
  /** Tags маркирующие repo/relay контейнеры. Default ["repo", "relay"]. */
  readonly repoTags?: readonly string[];
  /**
   * Picomatch globs (case-insensitive). Container counts as a repo
   * even without an explicit tag if its name matches any pattern.
   * Closes the legacy-archive use case where naming convention
   * (`*_repository`, `*Storage`) carries the intent that the project
   * never got around to expressing as explicit tags. Default covers
   * `*_repo`, `*_repository`, `*_storage`, `*_dao`, `*_store` and
   * PascalCase variants.
   */
  readonly repoNamePatterns?: readonly string[];
}

const DEFAULT_REPO_TAGS: readonly string[] = ["repo", "relay"];

/** Outbox relay: reads its DB and publishes to a queue/topic. */
const RELAY_TAG = "relay";

const isQueueElement = (element: Element | undefined): boolean =>
  element?.kind === "ContainerQueue" || element?.kind === "ComponentQueue";

/**
 * Dependencies a repo must not have: anything but a database — except
 * that a relay may publish to a queue (the transactional-outbox relay
 * pattern: read the outbox table, push to the broker).
 */
const forbiddenRepoRelations = (
  repo: Element,
  model: Model,
): readonly Relation[] => {
  const relay = repo.tags.includes(RELAY_TAG);
  return repo.relations.filter((r) => {
    const target = targetOf(model, r);
    if (isDatabaseElement(target)) return false;
    return !(relay && isQueueElement(target));
  });
};

/** Repo identity: explicit tag OR name-convention match. Used by both
 *  check (to decide whether direct-db access from `c` is allowed) and
 *  fix (to spot an existing repo by name when offering to rewire). */
const isRepo = (
  element: Element,
  options: CrudOptions | undefined,
): boolean => {
  const tags = options?.repoTags ?? DEFAULT_REPO_TAGS;
  if (tags.some((t) => element.tags.includes(t))) return true;
  return matchesAnyName(
    element.name,
    options?.repoNamePatterns ?? DEFAULT_REPO_NAME_PATTERNS,
  );
};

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
  readonly model: Model;
  readonly syntax: FormatSyntax;
  readonly options: CrudOptions | undefined;
  readonly convention: NamingConvention;
  readonly planned: PlannedRelations;
  readonly removed: PlannedRelations;
  readonly readSource: FixContext["readSource"];
  readonly elementBoundaryMap: Map<string, Boundary>;
  /** DB name → repo this run creates for it (declared by the first fix). */
  readonly createdRepos: Map<string, string>;
  /** DBs that get a new repo somewhere in this run. */
  readonly pendingRepos: ReadonlySet<string>;
}

const isCrossBoundary = (
  run: CrudFixRun,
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

/** An existing repo for `db` — tagged or recognised by name. */
const findExistingRepo = (
  run: CrudFixRun,
  accessor: Element,
  db: Element,
): Element | undefined =>
  // Stryker disable next-line ConditionalExpression
  allElements(run.model).find(
    (c) =>
      c !== accessor &&
      c.relations.some((r) => r.to === db.name) &&
      isRepo(c, run.options),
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
  const probe = { ...run, pendingRepos: out };
  for (const accessor of accessors) {
    for (const rel of accessor.relations) {
      const db = targetOf(run.model, rel);
      if (!db || !isDatabaseElement(db)) continue;
      if (!db.sourceLocation || !rel.sourceLocation) continue;
      if (isCrossBoundary(probe, accessor, db)) continue;
      if (findExistingRepo(probe, accessor, db)) continue;
      if (deriveRepoName(db.name, run.convention) in run.model.elements)
        continue;
      out.add(db.name);
    }
  }
  return out;
};

const fixNonRepoAccessesDb = (
  accessor: Element,
  run: CrudFixRun,
): FixResult | undefined => {
  const { model, syntax, options, readSource } = run;
  const ownerTags = options?.repoTags ?? DEFAULT_REPO_TAGS;
  const isOwner = (e: Element): boolean => isRepo(e, options);
  const dbRels = accessor.relations.filter((r) =>
    isDatabaseElement(targetOf(model, r)),
  );
  // What each rewired DB edge now goes through — for the fix description,
  // which has to name the real target (a repo, or another context's API).
  const routes: string[] = [];

  const reroute = (
    rel: Relation & { readonly sourceLocation: SourceLocation },
    to: string,
  ): SourceEdit =>
    // The DB protocol (SQL, PostgreSQL…) described the old edge; the new
    // one is a call to a repo or a service, so it is dropped.
    replaceRelation(
      rel,
      accessor.name,
      accessor.name,
      to,
      { description: rel.description, tags: rel.tags },
      syntax,
      readSource,
    );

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
      );
      if (!redirectTarget) return [];
      // If the existing repo was identified by name convention only
      // (no explicit tag), the rewire alone isn't enough — re-running
      // `check` would still flag the same accessor because
      // `existingRepo.tags` lacks the repo tag. Add the canonical tag to
      // the repo's declaration in place so the rule converges in one
      // --fix pass. Regenerating the whole declaration instead would
      // drop what the model doesn't carry (DSL nested relationships).
      const repoNeedsTagging = !ownerTags.some((t) =>
        existingRepo.tags.includes(t),
      );
      const canonicalRepoTag = ownerTags[0] ?? "repo";
      let tagEdits: SourceEdit[] = [];
      if (repoNeedsTagging) {
        const edits = tagInPlace(
          existingRepo,
          canonicalRepoTag,
          syntax,
          readSource,
        );
        if (!edits) {
          consola.warn(
            `fix crud: cannot tag "${existingRepo.name}" as ${canonicalRepoTag} in place — route ${accessor.name} through it manually`,
          );
          return [];
        }
        tagEdits = edits;
      }
      routes.push(`${db.name} via ${redirectTarget.name}`);
      return [...tagEdits, reroute(located, redirectTarget.name)];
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
        );
        if (!redirectTarget) return [];
        routes.push(`${db.name} via ${redirectTarget.name}`);
        return [reroute(located, redirectTarget.name)];
      }
      consola.warn(
        `fix crud: "${accessor.name}" accesses "${db.name}" cross-boundary with no existing repo — fix manually`,
      );
      return [];
    }

    // A repo another accessor's fix declares in this run: just use it.
    const created = run.createdRepos.get(db.name);
    if (created !== undefined) {
      routes.push(`${db.name} via new repo ${created}`);
      return [reroute(located, created)];
    }

    const repoName = deriveRepoName(db.name, run.convention);
    if (repoName in model.elements) {
      consola.warn(
        `fix crud: cannot create repo for "${db.name}" — "${repoName}" already exists`,
      );
      return [];
    }

    if (!db.sourceLocation) return [];

    // New repo + its hop edge insert as one block right after the DB
    // container; the offending direct edge is replaced in place.
    const newDecls = [
      syntax.containerDecl({
        name: repoName,
        label: deriveRepoLabel(db.name),
        // Same C4 level as the DB it fronts: a repo next to a ComponentDb
        // is a Component.
        kind: db.kind.startsWith("Component") ? "Component" : "Container",
        external: false,
        description: "",
        tags: [ownerTags[0] ?? "repo"],
        relations: [],
      }),
      // The DB protocol moves to repo → db; the label keeps saying what
      // the access was for.
      syntax.relationDecl(repoName, db.name, {
        description: rel.description,
        technology: rel.technology,
      }),
    ];
    run.createdRepos.set(db.name, repoName);
    routes.push(`${db.name} via new repo ${repoName}`);
    return [
      insertLinesAfter(db.sourceLocation, newDecls, readSource),
      // accessor → repo is a service call whose protocol the model
      // doesn't know yet.
      reroute(located, repoName),
    ];
  });

  if (edits.length === 0) return undefined;

  return {
    ruleId: "crud",
    description: `Route ${accessor.name} → ${routes.join(", ")}`,
    edits,
  };
};

const fixRepoWithNonDbDeps = (
  repo: Element,
  model: Model,
  removed: PlannedRelations,
): FixResult | undefined => {
  const nonDbRels = forbiddenRepoRelations(repo, model);
  if (nonDbRels.length === 0) return undefined;

  const edits: SourceEdit[] = nonDbRels.flatMap((rel): SourceEdit[] =>
    rel.sourceLocation ? [{ kind: "remove", range: rel.sourceLocation }] : [],
  );
  if (edits.length === 0) return undefined;

  // Tell later redirects in this run the edge is gone — unless another
  // declaration of it (one without a location) survives.
  for (const target of new Set(nonDbRels.map((r) => r.to))) {
    const all = repo.relations.filter((r) => r.to === target);
    if (all.every((r) => r.sourceLocation))
      planRelation(removed, repo.name, target);
  }

  return {
    ruleId: "crud",
    description: `Remove non-database dependencies from repo ${repo.name}`,
    edits,
  };
};

/**
 * Database per CRUD-service: containers без repo-tag не должны напрямую
 * обращаться к databases. Доступ через repo/relay прокси. Repo-контейнеры
 * наоборот должны только базы трогать (no external deps).
 */
export const crudRule: RuleDefinition<CrudOptions> = {
  name: "crud",
  description:
    "Direct database access only through repo/relay containers; repos must access databases only",
  rationale:
    "Mixing business logic with raw SQL or storage calls couples a domain service to its persistence schema and makes both harder to evolve. Funnelling data access through a dedicated repo/relay container standardises the API surface (one CRUD endpoint per data store), lets the DB owner optimise indexes and query patterns for a known shape, and lines up with the Single Responsibility and Common Closure principles — services hold logic, repos hold persistence.",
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

    for (const element of allElements(model)) {
      const dbRelations = element.relations.filter((r) =>
        isDatabaseElement(targetOf(model, r)),
      );
      const isRepoContainer = isRepo(element, options);

      if (!isRepoContainer && dbRelations.length > 0) {
        // Anchor on the first direct-db edge — lint-style click jumps
        // to the `Rel(...)` that broke the rule. Related anchors list
        // every DB this element directly touches.
        const firstEdge = dbRelations[0];
        const related: RelatedLocation[] = [];
        for (const r of dbRelations) {
          const db = getElement(model, r.to);
          if (db?.sourceLocation) {
            related.push({
              sourceLocation: db.sourceLocation,
              message: `database: ${r.to}`,
            });
          }
        }
        violations.push({
          target: element.name,
          targetKind: "element" as const,
          message: `directly accesses database ${dbRelations.map((r) => r.to).join(", ")} — add a repo or relay`,
          ...(firstEdge.sourceLocation
            ? { sourceLocation: firstEdge.sourceLocation }
            : {}),
          ...(related.length > 0 ? { relatedLocations: related } : {}),
        });
      }

      const nonDbRels = isRepoContainer
        ? forbiddenRepoRelations(element, model)
        : [];
      if (nonDbRels.length > 0) {
        const nonDbTargets = nonDbRels.map((r) => r.to).join(", ");
        const firstEdge = nonDbRels[0];
        const related: RelatedLocation[] = [];
        for (const r of nonDbRels) {
          const target = getElement(model, r.to);
          if (target?.sourceLocation) {
            related.push({
              sourceLocation: target.sourceLocation,
              message: `non-db dependency: ${r.to}`,
            });
          }
        }
        violations.push({
          target: element.name,
          targetKind: "element" as const,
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
    const repos = elements.filter((e) => isRepo(e, options));
    const accessors = elements.filter((e) => !isRepo(e, options));

    // Removals first: a redirect checked for cycles later in this pass
    // must not count an edge the same pass deletes.
    const byElement = new Map<Element, FixResult>();
    for (const repo of repos) {
      const fix = fixRepoWithNonDbDeps(repo, model, removed);
      if (fix) byElement.set(repo, fix);
    }

    const base = {
      model,
      syntax,
      options,
      convention,
      planned: ctx.plannedRelations ?? createPlannedRelations(),
      removed,
      readSource: ctx.readSource,
      elementBoundaryMap: buildElementBoundaryMap(model),
      createdRepos: new Map<string, string>(),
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
