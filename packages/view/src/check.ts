import type { AactConfig, Model, RuleDefinition, Violation } from "aact";
import { ruleRegistry } from "aact";

/** One rule violation, as `aact check --json` reports it. */
export interface ViewViolation extends Violation {
  readonly ruleId: string;
}

export interface ViewCheck {
  /** Rules that ran, in registry order (built-ins, then custom). */
  readonly rules: readonly string[];
  readonly violations: readonly ViewViolation[];
  /** Rules that threw. The workbench shows them instead of failing
   *  the whole reload, since the model itself loaded fine. */
  readonly failures: readonly { ruleId: string; message: string }[];
}

const BUILTIN = new Set(ruleRegistry.map((r) => r.name));

/** Mirrors `isRuleEnabled` in the core CLI: built-ins are opt-in,
 *  custom rules run once registered; `false` turns either off. */
const isEnabled = (rules: AactConfig["rules"], name: string): boolean => {
  const value = (rules as Record<string, unknown> | undefined)?.[name];
  if (value === false) return false;
  return BUILTIN.has(name) ? value !== undefined : true;
};

/**
 * Run the configured rules against the model the workbench just
 * loaded — the same set and options `aact check` uses, so the canvas
 * and the CLI agree. A custom rule that clashes with an earlier name
 * is skipped here; `aact check` reports that as a config error.
 */
export const runChecks = (model: Model, config: AactConfig): ViewCheck => {
  const seen = new Set<string>();
  const effective: RuleDefinition[] = [];
  for (const rule of [
    ...ruleRegistry,
    ...((config.customRules ?? []) as readonly RuleDefinition[]),
  ]) {
    if (seen.has(rule.name)) continue;
    seen.add(rule.name);
    effective.push(rule);
  }

  const rules: string[] = [];
  const violations: ViewViolation[] = [];
  const failures: { ruleId: string; message: string }[] = [];
  for (const rule of effective) {
    if (!isEnabled(config.rules, rule.name)) continue;
    rules.push(rule.name);
    const value = (config.rules as Record<string, unknown> | undefined)?.[
      rule.name
    ];
    try {
      for (const v of rule.check(
        model,
        typeof value === "object" ? value : undefined,
      )) {
        violations.push({ ruleId: rule.name, ...v });
      }
    } catch (error) {
      failures.push({
        ruleId: rule.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { rules, violations, failures };
};
