import type { Element } from "../model";
import {
  foreignTarget,
  hasTag,
  ownCallers,
  SERVICE_KINDS,
} from "./lib/elementRoles";
import {
  DEFAULT_ACL_NAME_PATTERNS,
  matchesAnyName,
} from "./lib/namingPatterns";
import type { RuleDefinition, Violation } from "./types";

export interface ApiGatewayOptions {
  /** Tag, который маркирует ACL-контейнер. Default "acl". */
  readonly aclTag?: string;
  /** Regex для определения "это gateway technology". Default /gateway/i. */
  readonly gatewayPattern?: RegExp;
  /**
   * Picomatch globs (case-insensitive). Container counts as an ACL
   * even without an explicit tag if its name matches any pattern.
   * Shared semantics with `acl.namePatterns` — see that option for
   * default list and rationale.
   */
  readonly aclNamePatterns?: readonly string[];
}

/** ACL identity = explicit tag OR name-convention match. Mirrors the
 *  `isAcl` helper in `acl.ts` (kept inline to avoid coupling rules
 *  through helper imports). */
const isAcl = (
  element: Pick<Element, "name" | "tags">,
  options: ApiGatewayOptions | undefined,
): boolean => {
  const tag = options?.aclTag ?? "acl";
  if (hasTag(element.tags, tag)) return true;
  return matchesAnyName(
    element.name,
    options?.aclNamePatterns ?? DEFAULT_ACL_NAME_PATTERNS,
  );
};

/**
 * API Gateway pattern: ACL-контейнеры, зовущие внешние системы, должны
 * проходить через API Gateway (technology содержит "gateway").
 */
export const apiGatewayRule: RuleDefinition<ApiGatewayOptions> = {
  name: "apiGateway",
  description:
    "ACL containers calling external systems must route through an API Gateway",
  rationale:
    "Outbound traffic to external systems crosses a trust + observability boundary every call. Routing it through a dedicated API Gateway centralises retry / circuit-breaker / rate-limit policy, gives one place to instrument latency and error metrics, and reduces the blast radius of credential rotation. Without a gateway, every ACL container reimplements the same retry/auth/timeout logic — drift between containers is inevitable.",
  examples: [
    {
      label: "bad",
      source: `Container(payment_acl, "Payment ACL", $tags="acl")
System_Ext(payment_api, "Payment API")
Rel(payment_acl, payment_api, "POST", "HTTPS")`,
      note: "Direct HTTPS — no gateway, every ACL handles retries / auth itself.",
    },
    {
      label: "good",
      source: `Container(payment_acl, "Payment ACL", $tags="acl")
System_Ext(payment_api, "Payment API")
Rel(payment_acl, payment_api, "POST", "HTTPS via API Gateway")`,
      note: "Technology field mentions `gateway` — rule recognises the routing path.",
    },
  ],

  check(model, options) {
    // A user RegExp with `g` / `y` is stateful: `test()` advances
    // `lastIndex`, so the same technology string alternates between
    // match and miss across relations. Rebuild without those flags.
    const userPattern = options?.gatewayPattern;
    const gatewayPattern = userPattern
      ? new RegExp(
          userPattern.source,
          userPattern.flags.replaceAll(/[gy]/g, ""),
        )
      : /gateway/i;
    const violations: Violation[] = [];

    for (const element of ownCallers(model, SERVICE_KINDS)) {
      const isAdapter =
        isAcl(element, options) ||
        (element.container && isAcl(element.container, options));
      if (!isAdapter) continue;

      for (const rel of element.relations) {
        const target = foreignTarget(model, rel);
        if (!target) continue;

        const techs = rel.technology?.split(", ") ?? [];
        if (!techs.some((t) => gatewayPattern.test(t))) {
          violations.push({
            target: element.name,
            targetKind: element.targetKind,
            message: `calls external "${rel.to}" without going through an API Gateway`,
            ...(rel.sourceLocation
              ? { sourceLocation: rel.sourceLocation }
              : {}),
            ...(target.sourceLocation
              ? {
                  relatedLocations: [
                    {
                      sourceLocation: target.sourceLocation,
                      message: `external system: ${rel.to}`,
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
