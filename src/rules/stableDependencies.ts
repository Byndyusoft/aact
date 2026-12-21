import type { Model } from "../model";
import { getBoundary, getElement } from "../model";
import type { Caller } from "./lib/elementRoles";
import { isOwnTarget, ownCallers, SERVICE_KINDS } from "./lib/elementRoles";
import type { RuleDefinition, Violation } from "./types";

/** Reserved options shape — `Record<string, never>` rejects unknown
 *  keys today; future fields land via a non-empty interface and a
 *  breaking-change note. */
export type StableDependenciesOptions = Record<string, never>;

/**
 * Stable Dependencies Principle: зависимости должны идти от менее стабильных
 * к более стабильным (instability = efferent / (afferent + efferent)).
 * Persons and external elements are excluded from the computation: a user
 * calling the web app is not a dependent the web app has to stay stable for.
 * A system or container with nested elements counts like any other when a
 * relation is written on it and no nested one details it.
 */

const computeCoupling = (
  model: Model,
  callers: readonly Caller[],
): { ca: Map<string, number>; ce: Map<string, number> } => {
  const ca = new Map<string, number>();
  const ce = new Map<string, number>();
  const add = (counts: Map<string, number>, name: string): void => {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  };

  for (const c of callers) {
    for (const rel of c.relations) {
      if (!isOwnTarget(model, rel.to)) continue;
      add(ce, c.name);
      add(ca, rel.to);
    }
  }

  return { ca, ce };
};

export const stableDependenciesRule: RuleDefinition<StableDependenciesOptions> =
  {
    name: "stableDependencies",
    description:
      "Dependencies should point toward more stable containers (instability calculation)",
    rationale:
      "Robert Martin's Stable Dependencies Principle: depend in the direction of stability. Instability `I = Ce / (Ca + Ce)` (efferent / total coupling) approximates how often a component is likely to change — a leaf consumer (`I=1`) is volatile, a widely-depended-on shared kernel (`I=0`) is stable. When a stable component depends on a volatile one, the volatility ripples backwards into the foundation — every change in the leaf forces a re-release of the core. Pointing dependencies toward stability prevents this cascade. Coupling is counted between our own elements only — people and external systems neither add afferent nor efferent coupling.",
    examples: [
      {
        label: "bad",
        source: `Container(user_lib, "User Lib")
Container(feature_x, "Feature X")
Container(consumer_a, "A")
Container(consumer_b, "B")
Container(payments, "Payments")
Container(search, "Search")
Rel(consumer_a, user_lib, "")
Rel(consumer_b, user_lib, "")
Rel(user_lib, feature_x, "")
Rel(feature_x, payments, "")
Rel(feature_x, search, "")`,
        note: "`user_lib` is stable (Ca=2, Ce=1 → I≈0.33) but depends on `feature_x` (Ca=1, Ce=2 → I≈0.67) — a volatile feature is now in the foundation.",
      },
      {
        label: "good",
        source: `Container(user_lib, "User Lib")
Container(feature_x, "Feature X")
Rel(feature_x, user_lib, "")`,
        note: "Dependency reversed — volatile feature depends on stable lib.",
      },
    ],

    check(model) {
      const violations: Violation[] = [];
      const callers = ownCallers(model, SERVICE_KINDS);
      const { ca, ce } = computeCoupling(model, callers);

      // Only asked about the ends of a counted relation, so never 0 / 0.
      const instability = (name: string): number => {
        const efferent = ce.get(name) ?? 0;
        return efferent / ((ca.get(name) ?? 0) + efferent);
      };

      for (const c of callers) {
        for (const rel of c.relations) {
          if (!isOwnTarget(model, rel.to)) continue;
          const iSource = instability(c.name);
          const iTarget = instability(rel.to);
          if (iSource < iTarget) {
            // Anchor on the offending edge so the lint-style table /
            // OSC8 hyperlink jumps straight to the `Rel(c, rel.to, …)`
            // line that broke the principle — same precision as crud/
            // acl/acyclic. Falls back to the source container in the
            // CLI layer when the loader didn't populate `sourceLocation`.
            const target =
              getElement(model, rel.to) ?? getBoundary(model, rel.to);
            violations.push({
              target: c.name,
              targetKind: c.targetKind,
              message: `stable module (I=${iSource.toFixed(2)}) depends on less stable "${rel.to}" (I=${iTarget.toFixed(2)}) — dependencies should point toward stability`,
              ...(rel.sourceLocation
                ? { sourceLocation: rel.sourceLocation }
                : {}),
              ...(target?.sourceLocation
                ? {
                    relatedLocations: [
                      {
                        sourceLocation: target.sourceLocation,
                        message: `less stable dependency: ${rel.to} (I=${iTarget.toFixed(2)})`,
                      },
                    ],
                  }
                : {}),
            });
          }
        }
      }

      return violations;
    },
  };
