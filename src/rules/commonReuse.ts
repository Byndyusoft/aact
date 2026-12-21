import type { Boundary, Model, SourceLocation } from "../model";
import { boundaryEnd, nestingOf } from "../model";
import { ownCallers, SERVICE_KINDS } from "./lib/elementRoles";
import type { RuleDefinition, Violation } from "./types";

/** Reserved options shape — `Record<string, never>` rejects unknown
 *  keys today; future fields land via a non-empty interface and a
 *  breaking-change note. */
export type CommonReuseOptions = Record<string, never>;

/**
 * Common Reuse Principle: если consumer использует часть public surface
 * другого boundary, он должен использовать всё. "Используешь часть —
 * используй полностью, или не используй вообще."
 *
 * Consumers are boundaries; an element declared outside every boundary
 * is its own consumer. Public surface = elements of a boundary called
 * from outside it by our own software (per the ADR: incoming calls from
 * microservices of other contexts). Persons and external systems are
 * neither consumers nor make an element public — a customer using the
 * web app or a partner's webhook says nothing about how our contexts
 * reuse each other.
 */

const buildBoundaryLookup = (model: Model): Map<string, Boundary> => {
  const map = new Map<string, Boundary>();
  for (const boundary of Object.values(model.boundaries)) {
    for (const containerName of boundary.elementNames) {
      map.set(containerName, boundary);
    }
    // A nested system or container is part of its parent too; it matters
    // for the relations that end at it rather than at something inside.
    for (const nested of boundary.boundaryNames) {
      if (nested !== boundary.name && boundaryEnd(model, nested)) {
        map.set(nested, boundary);
      }
    }
  }
  return map;
};

/** Who consumes a provider boundary: another boundary, or — for an
 *  element declared outside every boundary — that element on its own. */
interface Consumer {
  readonly name: string;
  readonly kind: "boundary" | "element";
}

interface Usage {
  readonly consumer: Consumer;
  readonly provider: Boundary;
  readonly used: Set<string>;
  /** First cross-boundary edge seen for this (consumer, provider) pair —
   *  the violation anchor, so the lint-style table / OSC8 link jumps to
   *  the partial-usage call instead of the consumer header. */
  firstEdgeLoc?: SourceLocation;
}

const collectPublicAndUsage = (
  model: Model,
  boundaryOf: Map<string, Boundary>,
): {
  publicOf: Map<Boundary, Set<string>>;
  usages: Usage[];
} => {
  const publicOf = new Map<Boundary, Set<string>>();
  const usageByKey = new Map<string, Usage>();

  for (const source of ownCallers(model, SERVICE_KINDS)) {
    const srcBoundary = boundaryOf.get(source.name);
    const consumer: Consumer = srcBoundary
      ? { name: srcBoundary.name, kind: "boundary" }
      : { name: source.name, kind: source.targetKind };

    for (const rel of source.relations) {
      const tgtBoundary = boundaryOf.get(rel.to);
      if (!tgtBoundary || tgtBoundary === srcBoundary) continue;

      let pub = publicOf.get(tgtBoundary);
      if (!pub) {
        pub = new Set();
        publicOf.set(tgtBoundary, pub);
      }
      pub.add(rel.to);

      const key = `${consumer.kind}\0${consumer.name}\0${tgtBoundary.name}`;
      let usage = usageByKey.get(key);
      if (!usage) {
        usage = { consumer, provider: tgtBoundary, used: new Set() };
        usageByKey.set(key, usage);
      }
      usage.used.add(rel.to);
      if (rel.sourceLocation && !usage.firstEdgeLoc) {
        usage.firstEdgeLoc = rel.sourceLocation;
      }
    }
  }

  return { publicOf, usages: [...usageByKey.values()] };
};

export const commonReuseRule: RuleDefinition<CommonReuseOptions> = {
  name: "commonReuse",
  description:
    "Consumers using part of a boundary's public surface should use all of it",
  rationale:
    "Robert Martin's Common Reuse Principle: 'classes that are reused together belong in the same package.' Applied at the C4 boundary level, this means a context's public API is either consumed as a coherent whole or not at all — picking-and-choosing parts forces the boundary to maintain unstable shapes for every consumer's slice. If most consumers only need a fraction, that fraction wants to move to its own boundary; if everyone uses everything, the current boundary is correctly sized. Only our own services count: people and external systems are neither consumers nor make an element part of the public surface.",
  examples: [
    {
      label: "bad",
      source: `System_Boundary(billing, "Billing") {
  Container(invoice, "Invoice")
  Container(tax, "Tax")
  Container(refund, "Refund")
}
Container(orders, "Orders")
Container(support, "Support")
Rel(orders, invoice, "")
Rel(support, invoice, "")
Rel(support, refund, "")`,
      note: "`invoice` and `refund` are billing's public surface (called from outside it; `tax` is private). `orders` uses only `invoice` — partial coupling. Either `refund` belongs in its own context, or `orders` should depend on all of billing's public API.",
    },
    {
      label: "good",
      source: `System_Boundary(billing, "Billing") {
  Container(invoice, "Invoice")
  Container(tax, "Tax")
}
Container(orders, "Orders")
Rel(orders, invoice, "")
Rel(orders, tax, "")`,
      note: "`orders` is the only consumer and calls both `invoice` and `tax` — full coverage of billing's public surface.",
    },
  ],
  adrPath: "ADRs/Common Reuse Principle.md",

  check(model) {
    const nesting = nestingOf(model);
    const boundaryOf = buildBoundaryLookup(model);
    const { publicOf, usages } = collectPublicAndUsage(model, boundaryOf);
    const violations: Violation[] = [];

    for (const { consumer, provider, used, firstEdgeLoc } of usages) {
      const pubNames = publicOf.get(provider)!;
      if (used.size >= pubNames.size) continue;

      // A nested container next to what it uses is itself a public part of
      // the provider, and nobody reuses itself.
      const own = new Set([
        consumer.name,
        ...nesting.ancestorsOf(consumer.name),
      ]);
      const missing = [...pubNames].filter((n) => !used.has(n) && !own.has(n));
      if (missing.length === 0) continue;
      violations.push({
        target: consumer.name,
        targetKind: consumer.kind,
        message: `uses ${[...used].join(", ")} of "${provider.name}" but not ${missing.join(", ")} — all public services of a context should be used together`,
        ...(firstEdgeLoc ? { sourceLocation: firstEdgeLoc } : {}),
      });
    }

    return violations;
  },
};
