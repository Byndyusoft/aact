import consola from "consola";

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
import {
  createPlannedRelations,
  parentReaching,
  planRelation,
  reaches,
} from "./lib/boundaryUtils";
import {
  containerOf,
  foreignTarget,
  isAcl,
  isOwnSoftware,
  ownCallers,
  SERVICE_KINDS,
} from "./lib/elementRoles";
import {
  distinctDescription,
  freeName,
  insertLinesAfter,
  isNameable,
  isNameTaken,
  isRepeatedByParent,
  isSameName,
  movedRelation,
  namelessWarning,
  parentOf,
  parentsSay,
  replaceRelation,
  saysMoreThan,
  siblingLabelled,
} from "./lib/fixText";
import {
  detectNamingConvention,
  joinName,
  splitScopedName,
} from "./lib/namingUtils";
import type { ReadingOrder } from "./lib/sourceOrder";
import { isBefore, isWithin } from "./lib/sourceOrder";
import type {
  FixContext,
  FixResult,
  RelatedLocation,
  RuleDefinition,
  SourceEdit,
  Violation,
} from "./types";

export interface AclOptions {
  /** Tag, который маркирует ACL-контейнер. Default "acl". */
  readonly tag?: string;
  /**
   * Picomatch globs (case-insensitive). Container counts as an ACL
   * even without an explicit tag if its name matches any pattern.
   * Default covers common naming conventions: `*_adapter`,
   * `*_wrapper`, `*_connector`, `*_integration` and their kebab-case
   * and PascalCase variants. Override in `aact.config.ts` for
   * project-specific conventions.
   */
  readonly namePatterns?: readonly string[];
}

/**
 * What an ACL wraps: an external system (or container, database…). An
 * external Person is someone we talk to — an email, a notification — not a
 * foreign model to translate.
 */
const isForeign = (element: Element | undefined): element is Element =>
  element?.external === true && element.kind !== "Person";

const foreignRelations = (model: Model, element: Element): Relation[] =>
  element.relations.filter((r) => isForeign(targetOf(model, r)));

/**
 * An API gateway that forwards to an external system is the egress point
 * the `apiGateway` rule asks for, not a domain service leaking a foreign
 * model; wrapping it in its own ACL would put the adapter behind the
 * gateway. Recognised the way people name them: `gateway` / `gw` in a
 * tag, the identifier or the label.
 */
const looksLikeGateway = (element: Element): boolean =>
  [element.name, element.label, ...element.tags].some((text) =>
    /gateway|(?:^|[^a-z])gw(?:$|[^a-z])/i.test(text),
  );

/** The ACL lives on the same C4 level as the element it fronts. */
const aclKindFor = (kind: Anchor["kind"]): Element["kind"] => {
  if (kind.startsWith("Component")) return "Component";
  return kind === "System" ? "System" : "Container";
};

type Located<T> = T & { readonly sourceLocation: SourceLocation };

const hasLocation = <T extends { readonly sourceLocation?: SourceLocation }>(
  x: T,
): x is Located<T> => x.sourceLocation !== undefined;

/** The later of two declarations (the first when that can't be told). */
const later = (
  a: SourceLocation,
  b: SourceLocation,
  order: ReadingOrder | undefined,
): SourceLocation => (isBefore(a, b, order) ? b : a);

const locationKey = (loc: SourceLocation): string =>
  `${loc.file}\u0000${loc.end.offset}`;

/** One consumer → external relation the fix reroutes. */
interface Call {
  readonly consumer: Located<Element>;
  readonly rel: Located<Relation>;
}

type Anchor = Located<Pick<Element, "name" | "kind"> | Boundary>;

/** What one external system's ACL needs: who calls it, and the ACL. */
interface Plan {
  readonly external: Element;
  readonly calls: readonly Call[];
  /** A new ACL is declared next to this caller, on its C4 level. */
  readonly anchor: Anchor;
  readonly acl: string;
  /** What a new ACL is called. */
  readonly label?: string;
  /** Existing ACL declaration, or `undefined` when the fix declares it. */
  readonly existing?: Located<Element>;
}

/**
 * An existing ACL in front of `external`: one that already calls it,
 * preferring one that fronts nothing else, then by name.
 */
const findFrontingAcl = (
  model: Model,
  external: string,
  options: AclOptions | undefined,
): Element | undefined =>
  allElements(model)
    .filter(
      (e) =>
        isOwnSoftware(e) &&
        isAcl(e, options) &&
        e.relations.some((r) => r.to === external),
    )
    .map((e) => ({
      e,
      others: new Set(
        foreignRelations(model, e)
          .map((r) => r.to)
          .filter((to) => to !== external),
      ).size,
    }))
    .sort((a, b) => a.others - b.others || a.e.name.localeCompare(b.e.name))
    .at(0)?.e;

/**
 * Where a new ACL goes: next to the first caller in the source. If a
 * system or container calls too, next to that rather than to a component;
 * if the callers are components of several containers, next to the first
 * of those. An ACL inside one container is not for the others to use.
 */
const anchorOf = (
  model: Model,
  calls: readonly Call[],
  order: ReadingOrder | undefined,
): Anchor => {
  const consumers = calls.map((c) => c.consumer);
  const outer = consumers.filter((c) => !c.kind.startsWith("Component"));
  const [head, ...rest] = outer.length > 0 ? outer : consumers;
  let first = head;
  for (const consumer of rest) {
    if (isBefore(consumer.sourceLocation, first.sourceLocation, order))
      first = consumer;
  }
  if (outer.length > 0) return first;
  const container = containerOf(model, first);
  const isShared = consumers.some((c) => containerOf(model, c) !== container);
  return isShared && container && hasLocation(container) ? container : first;
};

/**
 * An ACL in front of `external` that is drawn with its components: a
 * `Boundary`, so there is no single element to route callers through.
 */
const findFrontingAclBoundary = (
  model: Model,
  external: string,
  options: AclOptions | undefined,
): Boundary | undefined =>
  Object.values(model.boundaries).find(
    (b) =>
      isAcl(b, options) &&
      [b, ...nestingOf(model).elementsIn(b)].some((e) =>
        e.relations?.some((r) => r.to === external),
      ),
  );

/**
 * Anti-corruption Layer: контейнер, который зовёт внешние системы, должен
 * быть тэгирован как ACL.
 *
 * v3: внешние системы определяются через `target.external === true`
 * (orthogonal flag), не через kind == "System_Ext". External Persons are
 * not systems to wrap.
 */
export const aclRule: RuleDefinition<AclOptions> = {
  name: "acl",
  description:
    "Containers calling external systems must be tagged as ACL (Anti-corruption Layer)",
  rationale:
    "An external system has its own model — vocabulary, error codes, serialisation, evolution cadence — that you don't control. When a domain service talks to it directly, that external model leaks: a schema change upstream forces ripple edits across every consumer. An Anti-corruption Layer is a translation boundary: one adapter container per external system, owning protocol/parsing concerns, exposing a domain-friendly API inward. The rest of the architecture stays oblivious of the foreign shape. Note for `--fix`: it routes every caller of an external system through one ACL for that system — the ACL that already calls it if there is one, otherwise a new `<external>_acl` — and leaves an element that looks like an API gateway (`gateway` / `gw` in its name, label or tags) for you to resolve. The ACL keeps the original technology on its edge to the external system, so with `apiGateway` enabled (as `aact init` configures) a new ACL is reported by `apiGateway` next — route it through your gateway by hand.",
  examples: [
    {
      label: "bad",
      source: `Container(orders, "Orders Service")
System_Ext(payment_provider, "External Payment API")
Rel(orders, payment_provider, "POST", "HTTPS")`,
      note: "Domain service `orders` talks directly to an external system — no adapter, schema couples.",
    },
    {
      label: "good",
      source: `Container(orders, "Orders Service")
Container(payment_acl, "Payment ACL", $tags="acl")
System_Ext(payment_provider, "External Payment API")
Rel(orders, payment_acl, "charges customer")
Rel(payment_acl, payment_provider, "POST", "HTTPS")`,
    },
  ],
  adrPath: "ADRs/Anti-corruption Layer.md",

  check(model, options) {
    const violations: Violation[] = [];

    for (const element of ownCallers(model, SERVICE_KINDS)) {
      const externalRelations = element.relations.filter((r) =>
        foreignTarget(model, r),
      );
      // A relation that doesn't say which nested element makes the call
      // may well start at the ACL among them.
      const hasAcl = [
        element,
        ...element.inside,
        ...(element.container ? [element.container] : []),
      ].some((e) => isAcl(e, options));

      if (!hasAcl && externalRelations.length > 0) {
        const targets = [...new Set(externalRelations.map((r) => r.to))];
        const names = targets.join(", ");
        const label = targets.length === 1 ? "system" : "systems";
        // Anchor on the first offending edge — lint-style "click on
        // violation, jump to the Rel line that broke the rule".
        const firstEdge = externalRelations[0];
        const related: RelatedLocation[] = [];
        for (const name of targets) {
          const target = getElement(model, name) ?? model.boundaries[name];
          if (target?.sourceLocation) {
            related.push({
              sourceLocation: target.sourceLocation,
              message: `external system: ${name}`,
            });
          }
        }
        violations.push({
          target: element.name,
          targetKind: element.targetKind,
          message: `calls external ${label} ${names} without an ACL layer`,
          ...(firstEdge.sourceLocation
            ? { sourceLocation: firstEdge.sourceLocation }
            : {}),
          ...(related.length > 0 ? { relatedLocations: related } : {}),
        });
      }
    }

    return violations;
  },

  /**
   * One ACL per external system (the ADR's adapter): every caller of an
   * external system is routed through the ACL that already calls it, or
   * through a new `<external>_acl` declared next to the first caller. A
   * caller's relation becomes the ACL's (edited in place, so its labels,
   * links and layout stay) and the caller gets a hop to the ACL instead.
   * Fixes that write next to the same declaration are one `FixResult`, so
   * they land together.
   */
  fix(ctx) {
    const { model, violations, options } = ctx;
    const tag = options?.tag ?? "acl";
    const convention = detectNamingConvention(model);

    // Who calls which external system, in violation order.
    const byExternal = new Map<string, Call[]>();
    for (const violation of violations) {
      const element = model.elements[violation.target];
      if (!element && model.boundaries[violation.target]) {
        consola.warn(
          `fix acl: "${violation.target}" calls an external system without naming the component that does — name it, or fix manually`,
        );
      }
      if (!isOwnSoftware(element)) continue;
      if (!hasLocation(element)) {
        consola.warn(
          `fix acl: skipping ${element.name} — a macro or a loop makes it, so there is no declaration to edit; fix manually`,
        );
        continue;
      }
      for (const rel of element.relations) {
        if (!boundaryEnd(model, rel.to) || !foreignTarget(model, rel)) continue;
        consola.warn(
          `fix acl: skipping ${element.name} → ${rel.to} — ${rel.to} has nested elements; put an ACL in front of it by hand`,
        );
      }
      const located = foreignRelations(model, element).filter(hasLocation);
      if (located.length === 0) continue;
      if (looksLikeGateway(element)) {
        consola.warn(
          `fix acl: skipping ${element.name} — it looks like an API gateway; an ACL behind it would not help. Route its callers through an ACL by hand, or tag it "${tag}" if it is the adapter.`,
        );
        continue;
      }
      // The caller and the external system both get named in new relations.
      const unnamed = [
        element,
        ...located.map((rel) => model.elements[rel.to]),
      ].find((e) => !isNameable(e, ctx));
      if (unnamed) {
        consola.warn(`fix acl: ${namelessWarning(unnamed.label)}`);
        continue;
      }
      for (const rel of located) {
        const calls = byExternal.get(rel.to) ?? [];
        calls.push({ consumer: element, rel });
        byExternal.set(rel.to, calls);
      }
    }

    const plannedRelations = ctx.plannedRelations ?? createPlannedRelations();
    const plannedRemovals = ctx.plannedRemovals ?? createPlannedRelations();
    const includeAsync = ctx.otherRules?.acyclic?.includeAsync;
    const closesCycle = (consumer: Element, acl: string): boolean => {
      if (
        !reaches(
          model,
          acl,
          consumer.name,
          plannedRelations,
          plannedRemovals,
          includeAsync,
        )
      ) {
        planRelation(plannedRelations, consumer.name, acl);
        return false;
      }
      consola.warn(
        `fix acl: routing ${consumer.name} through ${acl} would create a dependency cycle (${acl} already reaches ${consumer.name}) — fix manually`,
      );
      return true;
    };

    // A new ACL calls nothing of ours, but what is around it may.
    const closesParentCycle = (
      consumer: Element,
      anchor: Anchor,
      acl: string,
    ): boolean => {
      const parent = parentReaching(
        model,
        anchor.name,
        consumer.name,
        plannedRelations,
        plannedRemovals,
        includeAsync,
      );
      if (parent === undefined) return false;
      consola.warn(
        `fix acl: ${acl} would be inside ${parent}, and routing ${consumer.name} through it would create a dependency cycle (${parent} already reaches ${consumer.name}) — fix manually`,
      );
      return true;
    };

    const plans: Plan[] = [];
    const planned: string[] = [];
    const labels = new Set<string>();
    const reuse = (
      external: Element,
      calls: readonly Call[],
      existing: Located<Element>,
    ): void => {
      const acl = existing.name;
      const safe = calls.filter(
        ({ consumer, rel }) =>
          !isRepeatedByParent("acl", rel, consumer, acl, model) &&
          !closesCycle(consumer, acl),
      );
      if (safe.length === 0) return;
      const anchor = safe[0].consumer;
      plans.push({ external, calls: safe, anchor, acl, existing });
    };
    for (const [externalName, calls] of byExternal) {
      const external = model.elements[externalName];
      const fronting = findFrontingAcl(model, externalName, options);
      if (fronting) {
        if (!hasLocation(fronting)) continue;
        if (!isNameable(fronting, ctx)) {
          consola.warn(`fix acl: ${namelessWarning(fronting.label)}`);
          continue;
        }
        reuse(external, calls, fronting);
        continue;
      }
      const drawnInside = findFrontingAclBoundary(model, externalName, options);
      if (drawnInside) {
        consola.warn(
          `fix acl: "${drawnInside.name}" already fronts ${externalName} and has nested elements — point ${calls.map((c) => c.consumer.name).join(", ")} at it manually`,
        );
        continue;
      }
      // Declared in the first caller's scope, named after what it wraps.
      const anchor = anchorOf(model, calls, ctx.readingOrder);
      const { scope } = splitScopedName(anchor.name);
      const { local } = splitScopedName(externalName);
      const wanted = scope + joinName(local, "acl", convention);
      // Structurizr takes `Ext_ACL` and `ext_acl` for one name.
      const clash =
        model.elements[wanted] ??
        Object.values(model.elements).find((e) =>
          isSameName(e.name, wanted, ctx),
        );
      const acl = clash?.name ?? wanted;
      const isTaken = clash
        ? !(isAcl(clash, options) && hasLocation(clash))
        : isNameTaken(model, acl);
      if (isTaken) {
        consola.warn(
          `fix acl: skipping ${externalName} — ${acl} already exists and is not an ACL`,
        );
        continue;
      }
      if (planned.some((name) => isSameName(name, acl, ctx))) {
        consola.warn(
          `fix acl: skipping ${externalName} — ${acl} is already planned for another external system`,
        );
        continue;
      }
      planned.push(acl);
      if (clash && hasLocation(clash)) {
        reuse(external, calls, clash);
      } else {
        // Two foreign systems may have a container of the same name.
        const parent = parentOf(model, anchor.name) ?? "";
        const plain = `${external.label} ACL`;
        const inParent = (text: string): string =>
          JSON.stringify([parent, text.toLowerCase()]);
        const label = labels.has(inParent(plain))
          ? `${plain} (${externalName})`
          : plain;
        const namesake = siblingLabelled(label, anchor.name, ctx);
        if (namesake !== undefined) {
          consola.warn(
            `fix acl: skipping ${externalName} — "${namesake}" is already called "${label}"; route ${calls.map((c) => c.consumer.name).join(", ")} through it, or rename it and re-run`,
          );
          continue;
        }
        if (ctx.syntax.impliesParentRelations) labels.add(inParent(label));
        const name = freeName(acl, convention, ctx);
        const own = calls.filter(
          ({ consumer, rel }) =>
            !isRepeatedByParent("acl", rel, consumer, anchor.name, model) &&
            !closesParentCycle(consumer, anchor, name),
        );
        if (own.length > 0)
          plans.push({
            external,
            calls: own,
            anchor,
            acl: name,
            label,
          });
      }
    }

    return buildFixes(plans, ctx, tag);
  },
};

interface Block {
  readonly anchor: SourceLocation;
  /** Plan that opened the block; its group owns it. */
  readonly owner: number;
  readonly decls: string[];
  readonly rels: string[];
}

/** Edits for each plan, merged into one `FixResult` per shared insertion point. */
const buildFixes = (
  plans: readonly Plan[],
  ctx: FixContext<AclOptions>,
  tag: string,
): FixResult[] => {
  const { model, syntax, readingOrder: order } = ctx;
  const blocks = new Map<string, Block>();
  // Plans that write into the same block must land together: one group.
  const groupOf = plans.map((_, i) => i);
  const join = (a: number, b: number): void => {
    const from = groupOf[b];
    const to = groupOf[a];
    groupOf.forEach((g, i) => {
      if (g === from) groupOf[i] = to;
    });
  };
  const block = (anchor: SourceLocation, plan: number): Block => {
    const key = locationKey(anchor);
    const existing = blocks.get(key);
    if (existing) {
      join(existing.owner, plan);
      return existing;
    }
    const created: Block = { anchor, owner: plan, decls: [], rels: [] };
    blocks.set(key, created);
    return created;
  };
  const otherEdits = plans.map((): SourceEdit[] => []);
  // One ACL may front several systems; a caller asks it once per purpose.
  const hops = new Set<string>();

  plans.forEach((plan, index) => {
    const first = plan.anchor.sourceLocation;
    // Where the ACL is (or will be) declared.
    const aclAt = plan.existing?.sourceLocation ?? first;
    if (!plan.existing) {
      block(first, index).decls.push(
        syntax.containerDecl({
          name: plan.acl,
          label: plan.label ?? plan.acl,
          kind: aclKindFor(plan.anchor.kind),
          external: false,
          description: "",
          tags: [tag],
          relations: [],
        }),
      );
    }
    const aclElement = plan.existing;
    // What the ACL itself asks of the external system, now and after the fix.
    const onward: Relation[] =
      aclElement?.relations.filter((r) => r.to === plan.external.name) ?? [];
    const consumers = [...new Set(plan.calls.map((c) => c.consumer))];
    for (const consumer of consumers) {
      const rels = plan.calls
        .filter((c) => c.consumer === consumer)
        .map((c) => c.rel);
      // A caller nested in the container the ACL follows comes before it.
      const after = isWithin(consumer.sourceLocation, aclAt, order)
        ? aclAt
        : later(consumer.sourceLocation, aclAt, order);
      const at = block(after, index);
      const alreadyHops = consumer.relations.some((r) => r.to === plan.acl);
      const isHopTaken = (label: string): boolean =>
        parentsSay(consumer.name, plan.acl, label, after, ctx);
      if (!alreadyHops) {
        const labels = [
          ...new Set(
            rels
              .map((r) => r.description)
              .filter((d) => d !== undefined && d !== ""),
          ),
        ];
        const label = labels.join("; ");
        const description = isHopTaken(label)
          ? distinctDescription(label, plan.external.label, isHopTaken)
          : label;
        const hop = JSON.stringify([consumer.name, plan.acl, description]);
        if (!hops.has(hop)) {
          at.rels.push(
            syntax.relationDecl(consumer.name, plan.acl, {
              ...(description ? { description } : {}),
            }),
          );
        }
        hops.add(hop);
      }
      // A two-way integration (C4-PUML `BiRel`) stays two-way between the
      // ACL and the external system. The caller depends on the ACL, not the
      // other way round: that would be a cycle of our own.
      for (const rel of rels) {
        // Several callers may use the external system for the same thing:
        // from the ACL that is one relation, and Structurizr rejects a
        // second one with the same description. One that says more, or
        // over another protocol, is kept apart by its description.
        const described = (label: string): Relation[] =>
          onward.filter((r) => (r.description ?? "") === label);
        const alike = described(rel.description ?? "");
        const sameProtocol = alike.filter(
          (r) => !rel.technology || r.technology === rel.technology,
        );
        if (sameProtocol.some((r) => !saysMoreThan(rel, r))) {
          otherEdits[index].push({ kind: "remove", range: rel.sourceLocation });
          continue;
        }
        const hint =
          (sameProtocol.length === 0 && rel.technology) || consumer.label;
        const description =
          alike.length > 0
            ? distinctDescription(
                rel.description,
                hint,
                (label) => described(label).length > 0,
              )
            : rel.description;
        onward.push({ ...rel, description });
        const opts = {
          description,
          technology: rel.technology,
          tags: rel.tags,
        };
        // In place when the relation already sits after both its source
        // and the ACL declaration — nested in the consumer's own block or
        // ahead of the ACL, it would reference an element not declared
        // yet, so it moves next to the hop instead.
        const inPlace =
          !isWithin(rel.sourceLocation, consumer.sourceLocation, order) &&
          isBefore(aclAt, rel.sourceLocation, order);
        if (inPlace) {
          otherEdits[index].push(
            replaceRelation(
              rel,
              consumer.name,
              plan.acl,
              rel.to,
              opts,
              syntax,
              ctx.readSource,
              { keepBidirectional: true },
            ),
          );
        } else {
          otherEdits[index].push({ kind: "remove", range: rel.sourceLocation });
          at.rels.push(
            movedRelation(
              rel,
              plan.acl,
              rel.to,
              {
                ...opts,
                ...(isBidirectional(model, consumer, rel)
                  ? { bidirectional: true }
                  : {}),
              },
              ctx,
            ),
          );
        }
      }
    }
  });

  const results: FixResult[] = [];
  for (const group of new Set(groupOf)) {
    const members = plans.flatMap((_, i) => (groupOf[i] === group ? [i] : []));
    const edits: SourceEdit[] = [...blocks.values()]
      .filter((b) => groupOf[b.owner] === group)
      .map((b) =>
        insertLinesAfter(b.anchor, [...b.decls, ...b.rels], ctx.readSource),
      );
    for (const i of members) edits.push(...otherEdits[i]);
    if (edits.length === 0) continue;
    results.push({
      ruleId: "acl",
      description: members.map((i) => describe(plans[i])).join("; "),
      edits,
    });
  }
  return results;
};

const describe = (plan: Plan): string => {
  const callers = [...new Set(plan.calls.map((c) => c.consumer.name))].join(
    ", ",
  );
  return plan.existing
    ? `Route ${callers} → ${plan.external.name} through ACL ${plan.acl}`
    : `Add ACL ${plan.acl} for ${plan.external.name} (used by ${callers})`;
};

/** The external system declares the same relation back (C4-PUML `BiRel`). */
const isBidirectional = (
  model: Model,
  consumer: Element,
  rel: Located<Relation>,
): boolean =>
  model.elements[rel.to]?.relations.some(
    (back) =>
      back.to === consumer.name &&
      back.sourceLocation !== undefined &&
      locationKey(back.sourceLocation) === locationKey(rel.sourceLocation) &&
      back.sourceLocation.start.offset === rel.sourceLocation.start.offset,
  ) ?? false;
