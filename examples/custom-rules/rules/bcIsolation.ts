// In a real consumer project this would be `from "aact"`. We use the local
// monorepo path so the example can be tested in-place without `npm install`.
import type { Model } from "../../../src";
import { allRelations, defineRule, endOf, nestingOf } from "../../../src";

export interface BcIsolationOptions {
  /** Prefix marking a bounded-context tag. Default `"bc:"` → `bc:orders`. */
  readonly bcTagPrefix?: string;
  /** Suffix that marks the public-API container of a BC. Default `"_api"`. */
  readonly apiSuffix?: string;
  /** Tag that marks a message broker / event bus. Default `"broker"`. */
  readonly brokerTag?: string;
}

/**
 * `bcIsolation` — software in one bounded context must not call software in
 * another BC directly. Cross-BC traffic must go through either:
 *
 *   - the destination BC's public-API container (name ends with `apiSuffix`)
 *   - or a container tagged as `brokerTag` (message bus, event broker)
 *
 * This is C4-level enforcement of Bounded Contexts (DDD) — keeps domain
 * boundaries visible in the architecture and prevents accidental coupling
 * between teams.
 *
 * A container with no `bc:*` tag is ignored (shared infrastructure, logging,
 * tracing, etc.). To enforce ownership separately, see `requireOwnerTag`.
 *
 * A relation may be written on a system or container that has nested
 * elements. Those are boundaries, so the rule reads `allRelations` and
 * `endOf` rather than `model.elements` alone.
 */
export const bcIsolationRule = defineRule({
  name: "bcIsolation",
  description:
    "Cross-bounded-context calls must route through a *_api container or a broker-tagged container",

  check(model: Model, options?: BcIsolationOptions) {
    const bcPrefix = options?.bcTagPrefix ?? "bc:";
    const apiSuffix = options?.apiSuffix ?? "_api";
    const brokerTag = options?.brokerTag ?? "broker";

    const bcOf = (tags: readonly string[]): string | undefined =>
      tags.find((t) => t.startsWith(bcPrefix))?.slice(bcPrefix.length);

    const { isDetailed } = nestingOf(model);
    const violations = [];
    for (const { from, relation } of allRelations(model)) {
      // `shop -> crm` next to `shop.api -> crm.web` is the same dependency.
      if (isDetailed(from.name, relation)) continue;
      const target = endOf(model, relation);
      if (!target) continue;

      const sourceBc = bcOf(from.tags);
      const targetBc = bcOf(target.tags);
      if (!sourceBc || !targetBc || targetBc === sourceBc) continue;

      const targetIsApi = target.name.endsWith(apiSuffix);
      const targetIsBroker = target.tags.includes(brokerTag);
      if (targetIsApi || targetIsBroker) continue;

      violations.push({
        target: from.name,
        targetKind:
          from.name in model.boundaries
            ? ("boundary" as const)
            : ("element" as const),
        message: `crosses bounded contexts (${sourceBc} → ${targetBc}) via "${relation.to}" — route through *${apiSuffix} or a ${brokerTag}-tagged broker`,
      });
    }
    return violations;
  },
});
