import consola from "consola";

import type { Boundary, Element, Model, SourceLocation } from "../model";
import { allElements, getElement } from "../model";
import {
  buildBoundaryChains,
  buildElementContextMap,
  createPlannedRelations,
  planRelation,
  resolveRedirectTarget,
} from "./lib/boundaryUtils";
import {
  containerOf,
  hasAnyTag,
  hasTag,
  isOwnDatabase,
  isOwnSoftware,
  ownCallers,
  ownDatabaseBehind,
  SERVICE_KINDS,
} from "./lib/elementRoles";
import type { RewiredRelations } from "./lib/fixText";
import { canRedirect, isNameable, redirectRelation } from "./lib/fixText";
import {
  DEFAULT_RELAY_NAME_PATTERNS,
  DEFAULT_REPO_NAME_PATTERNS,
  matchesAnyName,
} from "./lib/namingPatterns";
import type {
  FixResult,
  RelatedLocation,
  RuleDefinition,
  SourceEdit,
  Violation,
} from "./types";

export interface DbPerServiceOptions {
  /**
   * Tags маркирующие repo/relay контейнеры — определяют owner of DB
   * (matched case-insensitively). With `relay` among them, containers
   * named `*_relay` / `*-relay` / `*Relay` count as relays too.
   */
  readonly ownerTags?: readonly string[];
  /**
   * Picomatch globs (case-insensitive). Container counts as an owner
   * (repo/relay) even without an explicit tag if its name matches
   * any pattern. Mirrors `crud.repoNamePatterns` — same defaults,
   * same intent. Configure independently when DB-owner naming
   * conventions diverge from generic repo conventions.
   */
  readonly ownerNamePatterns?: readonly string[];
}

const DEFAULT_OWNER_TAGS: readonly string[] = ["repo", "relay"];

/** Explicit owner tag (case-insensitive). */
const hasOwnerTag = (
  element: Pick<Element, "name" | "tags">,
  options: DbPerServiceOptions | undefined,
): boolean => hasAnyTag(element.tags, options?.ownerTags ?? DEFAULT_OWNER_TAGS);

/**
 * Transactional-outbox relay, when the configured owner tags include
 * `relay`: the `relay` tag or a `*_relay` / `*Relay` name. A relay reads
 * the outbox table next to the owning repo — it doesn't make the DB
 * shared.
 */
const isRelay = (
  element: Pick<Element, "name" | "tags">,
  options: DbPerServiceOptions | undefined,
): boolean =>
  hasTag(options?.ownerTags ?? DEFAULT_OWNER_TAGS, "relay") &&
  (hasTag(element.tags, "relay") ||
    matchesAnyName(element.name, DEFAULT_RELAY_NAME_PATTERNS));

/** Owner identity: explicit tag OR name-convention match. */
const isOwner = (
  element: Pick<Element, "name" | "tags">,
  options: DbPerServiceOptions | undefined,
): boolean =>
  hasOwnerTag(element, options) ||
  isRelay(element, options) ||
  matchesAnyName(
    element.name,
    options?.ownerNamePatterns ?? DEFAULT_REPO_NAME_PATTERNS,
  );

/**
 * DB name → elements that reach it directly and count towards its
 * ownership: our own software, minus relays (they read the outbox
 * alongside the owner). Model order; built once per fix run.
 */
const indexAccessors = (
  model: Model,
  options: DbPerServiceOptions | undefined,
): Map<string, Element[]> => {
  const byDb = new Map<string, Element[]>();
  for (const c of allElements(model)) {
    if (!isOwnSoftware(c) || isRelay(c, options)) continue;
    const container = containerOf(model, c);
    if (container && isRelay(container, options)) continue;
    for (const to of new Set(c.relations.map((r) => r.to))) {
      const list = byDb.get(to) ?? [];
      list.push(c);
      byDb.set(to, list);
    }
  }
  return byDb;
};

/**
 * The accessor closest to `db` in the boundary tree: one in the DB's own
 * boundary, else in the nearest enclosing one. `undefined` when the
 * nearest level holding any accessor holds more than one — no basis to
 * pick. A DB outside every boundary is "near" accessors outside every
 * boundary.
 */
const closestAccessor = (
  db: Element,
  accessors: readonly Element[],
  chains: Map<string, Boundary[]>,
): Element | undefined => {
  const dbChain = chains.get(db.name) ?? [];
  const levels: (Boundary | undefined)[] = [...dbChain];
  if (dbChain.length === 0) levels.push(undefined);
  for (const level of levels) {
    const here = accessors.filter((a) => chains.get(a.name)?.[0] === level);
    if (here.length === 1) return here[0];
    if (here.length > 1) return undefined;
  }
  return undefined;
};

/** The owner the fix routes the other accessors through, and why. */
interface ResolvedOwner {
  readonly owner: Element;
  /** Why this owner, when it was inferred rather than tagged. */
  readonly note?: string;
}

const resolveOwner = (
  model: Model,
  db: Element,
  accessors: readonly Element[],
  options: DbPerServiceOptions | undefined,
  chains: Map<string, Boundary[]>,
): ResolvedOwner | undefined => {
  const tagged = accessors.filter((c) => isOwner(c, options));
  if (tagged.length === 1) return { owner: tagged[0] };

  if (tagged.length > 1) {
    const owner = closestAccessor(db, tagged, chains) ?? tagged[0];
    return {
      owner,
      note: `several owners (${tagged.map((c) => c.name).join(", ")}) — picked ${owner.name}`,
    };
  }

  // The owner is a container drawn with its components: which of them the
  // others should call is not for a rewrite to choose.
  const owning = accessors
    .map((c) => containerOf(model, c))
    .find((c) => c && isOwner(c, options));
  if (owning) {
    consola.warn(
      `fix dbPerService: "${owning.name}" owns ${db.name} and has components inside — point the other accessors at it manually`,
    );
    return undefined;
  }

  const tagNames = (options?.ownerTags ?? DEFAULT_OWNER_TAGS).join("/");
  const owner = closestAccessor(db, accessors, chains);
  if (!owner) {
    consola.warn(
      `fix dbPerService: cannot tell which of ${accessors.map((c) => c.name).join(", ")} owns ${db.name} — tag the owner ${tagNames} and re-run`,
    );
    return undefined;
  }
  const where = chains.get(owner.name)?.[0];
  const place = where ? `, in "${where.name}"` : "";
  return {
    owner,
    note: `owner inferred: no ${tagNames} accessor; ${owner.name} is the closest one${place} — tag it ${tagNames} to make this explicit`,
  };
};

/**
 * Database per Service: одна база — один владелец. Если несколько
 * контейнеров напрямую обращаются к одной БД, это нарушение принципа.
 */
export const dbPerServiceRule: RuleDefinition<DbPerServiceOptions> = {
  name: "dbPerService",
  description:
    "Each database container must have a single owner (one repo/relay per DB)",
  rationale:
    "When two or more services share a database, the schema becomes a multi-team coupling point: every column rename, index change, or migration needs coordination across teams that otherwise wouldn't talk. This is the canonical 'shared database antipattern' — it kills the independence promise of microservices. One repo/relay container owns the DB, exposes a typed API, and absorbs all schema churn behind it. Other services consume the API, not the rows. A transactional-outbox relay that reads the outbox table next to the owner doesn't make the database shared, and people and external systems are not owners. Without a tagged owner, --fix routes through the accessor closest to the database in the boundary tree, or leaves the violation alone when there is no single closest one.",
  examples: [
    {
      label: "bad",
      source: `Container(orders, "Orders")
Container(billing, "Billing")
ContainerDb(orders_db, "Orders DB")
Rel(orders, orders_db, "SQL")
Rel(billing, orders_db, "SQL")`,
      note: "`orders_db` has two direct accessors — schema couples both teams.",
    },
    {
      label: "good",
      source: `Container(orders_repo, "Orders Repo", $tags="repo")
Container(orders, "Orders")
Container(billing, "Billing")
ContainerDb(orders_db, "Orders DB")
Rel(orders, orders_repo, "fetches")
Rel(billing, orders_repo, "fetches")
Rel(orders_repo, orders_db, "SQL")`,
    },
  ],
  adrPath: "ADRs/Database per CRUD-service.md",

  check(model, options) {
    const violations: Violation[] = [];
    const primaryAnchor = (
      db: Element | Boundary | undefined,
      edges: readonly { edgeLocation: SourceLocation | undefined }[],
    ): { sourceLocation?: SourceLocation } => {
      if (db?.sourceLocation) return { sourceLocation: db.sourceLocation };
      const fallback = edges[0]?.edgeLocation;
      return fallback ? { sourceLocation: fallback } : {};
    };
    // Track every accessor + its specific edge to the DB so we can
    // primary-anchor on the DB declaration (the conceptual location
    // of the problem: "this DB has too many owners") and list each
    // offending accessor edge as a related location.
    interface AccessorEdge {
      readonly name: string;
      readonly owner: string;
      readonly edgeLocation: SourceLocation | undefined;
    }
    const dbAccessMap = new Map<string, AccessorEdge[]>();

    // Only our own services own databases; relays ride along with the
    // owner (transactional outbox) and don't make a DB shared.
    for (const element of ownCallers(model, SERVICE_KINDS)) {
      const { container } = element;
      if (isRelay(element, options)) continue;
      if (container && isRelay(container, options)) continue;
      for (const rel of element.relations) {
        const db = ownDatabaseBehind(model, rel.to);
        if (db && db.name !== container?.name) {
          const existing = dbAccessMap.get(db.name);
          const edge = {
            name: element.name,
            // Components of one container are one owner.
            owner: (container ?? element).name,
            edgeLocation: rel.sourceLocation,
          };
          if (existing) existing.push(edge);
          else dbAccessMap.set(db.name, [edge]);
        }
      }
    }

    for (const [dbName, accessorEdges] of dbAccessMap) {
      // Ownership is per element: one accessor with several edges to the
      // DB (reads + writes) is still a single owner.
      const accessorNames = [...new Set(accessorEdges.map((a) => a.name))];
      if (new Set(accessorEdges.map((a) => a.owner)).size <= 1) continue;

      const dbElement = getElement(model, dbName);
      const db = dbElement ?? model.boundaries[dbName];
      // Everything a macro makes is at its call: one line per accessor there.
      const places = new Map<string, RelatedLocation>();
      for (const { name, edgeLocation: at } of accessorEdges) {
        if (!at) continue;
        const key = JSON.stringify([name, at.file, at.start.offset]);
        if (places.has(key)) continue;
        places.set(key, { sourceLocation: at, message: `accessor: ${name}` });
      }
      const related = [...places.values()];

      violations.push({
        target: dbName,
        targetKind: dbElement ? "element" : "boundary",
        message: `shared between ${accessorNames.join(", ")} — each database should have a single owner`,
        // Primary anchor: the DB declaration itself — that's where the
        // "too many owners" property lives. Falls back to first
        // accessor edge if the loader didn't populate the element's
        // location (regex-based loaders may leave it undefined).
        ...primaryAnchor(db, accessorEdges),
        ...(related.length > 0 ? { relatedLocations: related } : {}),
      });
    }

    return violations;
  },

  fix(ctx) {
    const { model, violations, options } = ctx;
    const elementBoundaryMap = buildElementContextMap(model);
    const chains = buildBoundaryChains(model);
    const planned = ctx.plannedRelations ?? createPlannedRelations();
    const removed = ctx.plannedRemovals ?? createPlannedRelations();
    const results: FixResult[] = [];
    const rewired: RewiredRelations = new Map();
    const accessorsByDb = indexAccessors(model, options);
    const containerAccessors = ownCallers(model, SERVICE_KINDS).filter(
      (c) => c.targetKind === "boundary" && !isRelay(c, options),
    );

    for (const violation of violations) {
      const db = getElement(model, violation.target);
      if (!isOwnDatabase(db)) {
        consola.warn(
          `fix dbPerService: ${violation.target} is described with what is inside it — give it a single owner manually`,
        );
        continue;
      }

      const accessors = accessorsByDb.get(db.name) ?? [];
      const container = containerAccessors.find((c) =>
        c.relations.some((r) => r.to === db.name),
      );
      if (container) {
        consola.warn(
          `fix dbPerService: "${container.name}" reaches ${db.name} without naming the component that does — name it, or fix manually`,
        );
        continue;
      }
      // Stryker disable next-line all
      if (accessors.length <= 1) continue;

      const resolved = resolveOwner(model, db, accessors, options, chains);
      if (!resolved) continue;
      const { owner, note } = resolved;

      // Components of the owning container are the same owner.
      const ownerOf = (e: Element): string => (containerOf(model, e) ?? e).name;
      // Where the rewired edges actually go — owner or the owning context's API.
      const targets = new Set<string>();
      const edits: SourceEdit[] = accessors
        .filter((c) => c !== owner && ownerOf(c) !== ownerOf(owner))
        .flatMap((accessor): SourceEdit[] => {
          // Another repo/relay is a co-owner, not a consumer: routing it
          // through `owner` would make one repo call another. Which one
          // keeps the DB is a design decision, not a rewrite.
          const container = containerOf(model, accessor);
          if (
            isOwner(accessor, options) ||
            (container && isOwner(container, options))
          ) {
            consola.warn(
              `fix dbPerService: "${accessor.name}" also owns ${db.name} — not redirecting it through ${owner.name}; merge or split the owners manually`,
            );
            return [];
          }
          const rels = accessor.relations.flatMap((rel) =>
            rel.to === db.name && rel.sourceLocation
              ? [{ rel, range: rel.sourceLocation }]
              : [],
          );
          // Stryker disable next-line all
          if (rels.length === 0) return [];

          const redirectTarget = resolveRedirectTarget(
            accessor,
            db,
            owner,
            (e) => isOwner(e, options),
            model,
            elementBoundaryMap,
            "dbPerService",
            planned,
            removed,
            (e) => isNameable(e, ctx),
            ctx.otherRules,
          );
          if (!redirectTarget) return [];
          // Every edge to the DB moves, not just the first — otherwise the
          // accessor still reaches the DB and the violation stays.
          const located = rels.map(({ rel, range }) => ({
            ...rel,
            sourceLocation: range,
          }));
          const isWritable = located.every((rel) =>
            canRedirect("dbPerService", rel, accessor, redirectTarget, ctx),
          );
          if (!isWritable) return [];
          planRelation(planned, accessor.name, redirectTarget.name);
          targets.add(redirectTarget.name);
          return located.flatMap((rel) =>
            redirectRelation(rel, accessor, redirectTarget, rewired, ctx),
          );
        });

      if (edits.length === 0) continue;

      const why = note ? ` (${note})` : "";
      results.push({
        ruleId: "dbPerService",
        description: `Redirect access to ${db.name} through ${[...targets].join(", ")}${why}`,
        edits,
      });
    }

    return results;
  },
};
