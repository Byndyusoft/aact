import consola from "consola";

import type { Element, Relation, SourceLocation } from "../model";
import { allElements, getElement, targetOf } from "../model";
import { insertLinesAfter, isWithin, replaceRelation } from "./lib/fixText";
import {
  DEFAULT_ACL_NAME_PATTERNS,
  matchesAnyName,
} from "./lib/namingPatterns";
import { detectNamingConvention, joinName } from "./lib/namingUtils";
import type {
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
   * `*_wrapper`, `*_client`, `*_connector`, `*_integration` and
   * PascalCase variants. Override in `aact.config.ts` for
   * project-specific conventions.
   */
  readonly namePatterns?: readonly string[];
}

/** Pick up explicit tag OR a name-convention match — covers legacy
 *  archives without explicit `acl` tags, agent-generated diagrams
 *  with naming conventions, and tagged-by-the-book modern projects. */
const isAcl = (element: Element, options: AclOptions | undefined): boolean => {
  const tag = options?.tag ?? "acl";
  if (element.tags.includes(tag)) return true;
  return matchesAnyName(
    element.name,
    options?.namePatterns ?? DEFAULT_ACL_NAME_PATTERNS,
  );
};

/**
 * Whose outgoing calls need an ACL: our own software. A Person talking to
 * an external system is a user, not an integration; an external element
 * calling another external one is outside our architecture.
 */
const needsAcl = (element: Element): boolean =>
  element.kind !== "Person" && !element.external;

/** The ACL lives on the same C4 level as the element it fronts. */
const aclKindFor = (kind: Element["kind"]): Element["kind"] => {
  if (kind.startsWith("Component")) return "Component";
  return kind === "System" ? "System" : "Container";
};

/**
 * Anti-corruption Layer: контейнер, который зовёт внешние системы, должен
 * быть тэгирован как ACL.
 *
 * v3: внешние системы определяются через `target.external === true`
 * (orthogonal flag), не через kind == "System_Ext".
 */
export const aclRule: RuleDefinition<AclOptions> = {
  name: "acl",
  description:
    "Containers calling external systems must be tagged as ACL (Anti-corruption Layer)",
  rationale:
    "An external system has its own model — vocabulary, error codes, serialisation, evolution cadence — that you don't control. When a domain service talks to it directly, that external model leaks: a schema change upstream forces ripple edits across every consumer. An Anti-corruption Layer is a translation boundary: one adapter container per external system, owning protocol/parsing concerns, exposing a domain-friendly API inward. The rest of the architecture stays oblivious of the foreign shape. Note for `--fix`: the ACL the auto-fix adds keeps the original technology on its edge to the external system, so with `apiGateway` enabled (as `aact init` configures) that new ACL is reported by `apiGateway` next — route it through your gateway by hand.",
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

    for (const element of allElements(model)) {
      if (!needsAcl(element)) continue;
      const externalRelations = element.relations.filter(
        (r) => targetOf(model, r)?.external === true,
      );

      if (!isAcl(element, options) && externalRelations.length > 0) {
        const names = externalRelations.map((r) => r.to).join(", ");
        const label = externalRelations.length === 1 ? "system" : "systems";
        // Anchor on the first offending edge — lint-style "click on
        // violation, jump to the Rel line that broke the rule".
        const firstEdge = externalRelations[0];
        const related: RelatedLocation[] = [];
        for (const r of externalRelations) {
          const target = getElement(model, r.to);
          if (target?.sourceLocation) {
            related.push({
              sourceLocation: target.sourceLocation,
              message: `external system: ${r.to}`,
            });
          }
        }
        violations.push({
          target: element.name,
          targetKind: "element" as const,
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

  fix(ctx) {
    const { model, violations, syntax, options } = ctx;
    const tag = options?.tag ?? "acl";
    const convention = detectNamingConvention(model);
    const results: FixResult[] = [];

    for (const violation of violations) {
      const element = model.elements[violation.target];
      if (!element?.sourceLocation || !needsAcl(element)) continue;

      const externalRels = element.relations.filter(
        (r) => targetOf(model, r)?.external === true,
      );
      if (externalRels.length === 0) continue;

      const aclName = joinName(element.name, "acl", convention);
      if (aclName in model.elements) {
        consola.warn(
          `fix acl: skipping ${element.name} — ${aclName} already exists`,
        );
        continue;
      }

      // A relationship nested in the element's own block (Structurizr
      // `api = container { -> ext }`) can't just be re-sourced in place:
      // the ACL is declared after that block, and a relationship from an
      // element not declared yet is dropped by the loader. Those move out,
      // next to the new ACL; the rest are re-sourced where they are.
      const elementLoc = element.sourceLocation;
      const located = externalRels.filter(
        (r): r is typeof r & { sourceLocation: SourceLocation } =>
          r.sourceLocation !== undefined,
      );
      // Nothing to re-source: adding an unused ACL wouldn't fix anything.
      if (located.length === 0) continue;
      const nested = located.filter((r) =>
        isWithin(r.sourceLocation, elementLoc),
      );
      const inPlace = located.filter((r) => !nested.includes(r));
      const relOpts = (rel: Relation) => ({
        description: rel.description,
        technology: rel.technology,
        tags: rel.tags,
      });

      // The hop element → ACL carries what the element was asking the
      // external system for; the protocol stays on ACL → external.
      const labels = [
        ...new Set(
          externalRels
            .map((r) => r.description)
            .filter((d) => d !== undefined && d !== ""),
        ),
      ];

      // The new ACL container, its hop edge and any moved relationships go
      // in as one block right after the offending element — a second anchor
      // "after the new container" wouldn't exist in the source yet.
      const newDecls = [
        syntax.containerDecl({
          name: aclName,
          label: `${element.label} ACL`,
          kind: aclKindFor(element.kind),
          external: false,
          description: "",
          tags: [tag],
          relations: [],
        }),
        syntax.relationDecl(
          element.name,
          aclName,
          labels.length > 0 ? { description: labels.join("; ") } : undefined,
        ),
        ...nested.map((rel) =>
          syntax.relationDecl(aclName, rel.to, relOpts(rel)),
        ),
      ];

      const edits: SourceEdit[] = [
        insertLinesAfter(elementLoc, newDecls, ctx.readSource),
        ...nested.map(
          (rel): SourceEdit => ({ kind: "remove", range: rel.sourceLocation }),
        ),
        ...inPlace.map((rel) =>
          replaceRelation(
            rel,
            element.name,
            aclName,
            rel.to,
            relOpts(rel),
            syntax,
            ctx.readSource,
          ),
        ),
      ];

      results.push({
        ruleId: "acl",
        description: `Add ACL layer for ${element.name}`,
        edits,
      });
    }

    return results;
  },
};
