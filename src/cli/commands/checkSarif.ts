import { createHash } from "node:crypto";

import type { SourceLocation } from "../../model";
import { ruleRegistry } from "../../rules/registry";
import type { RuleDefinition } from "../../rules/types";
import type {
  SarifAdapter,
  SarifLocation,
  SarifLog,
  SarifReportingDescriptor,
  SarifResult,
} from "../output";
import { AACT_INFO_URI, SARIF_SCHEMA_URI } from "../output/sarifReporter";
import {
  computeRepoRoot,
  sarifArtifactLocation,
  srcRootUri,
} from "../output/sarifUri";
import { adrHelpUri } from "../ruleHelpUri";
import type { CheckData, CheckViolation } from "./check";

/**
 * Build a `tool.driver.rules[]` catalogue from the built-in registry.
 * Custom rules registered via `aact.config.ts` aren't in the registry
 * but their violations still surface — SARIF allows `ruleId` without
 * a matching descriptor, so unknown rule ids show up as alerts with
 * just the id (consumers display the message verbatim).
 */
const buildRuleCatalogue = (
  rules: readonly RuleDefinition[],
): readonly SarifReportingDescriptor[] =>
  rules.map((r) => ({
    id: r.name,
    name: r.name,
    shortDescription: { text: r.description },
    // Same ADR-based passport as `RuleMetadata.helpUri` (check --json /
    // rule explain). Omitted when the rule has no ADR — the old
    // `#${name}` README anchor was a dead link.
    ...(r.adrPath ? { helpUri: adrHelpUri(r.adrPath) } : {}),
  }));

const ruleIndexMap = (
  rules: readonly RuleDefinition[],
): ReadonlyMap<string, number> => {
  const map = new Map<string, number>();
  rules.forEach((r, i) => map.set(r.name, i));
  return map;
};

/**
 * Stable hash for GitHub Code Scanning's alert deduplication. We
 * combine rule + target + message into a SHA-256 truncated to 16
 * hex chars — short enough to read, wide enough to avoid collisions.
 * `sourceLocation` is intentionally NOT folded in: edits that shift
 * line numbers should not break alert continuity.
 *
 * Emitted under two keys per result:
 *  - `primaryLocationLineHash` — the conventional key GitHub Code
 *    Scanning, ESLint SARIF formatter, Semgrep, etc. agree on.
 *    GitHub uses it specifically to keep alerts continuous across
 *    runs even when the alert moves between lines.
 *  - `aactViolationHash` — the same value, namespaced for tooling
 *    that wants to filter aact alerts specifically (or for
 *    debugging when `primaryLocationLineHash` competes with other
 *    SARIF producers in a multi-tool workflow).
 */
const fingerprint = (v: CheckViolation): string =>
  createHash("sha256")
    .update(`${v.ruleId}\0${v.target}\0${v.message}`)
    .digest("hex")
    .slice(0, 16);

const buildSarifLocation = (
  loc: SourceLocation | undefined,
  repoRoot: string,
  label?: string,
) => {
  const region = loc
    ? {
        startLine: loc.start.line,
        startColumn: loc.start.col,
        endLine: loc.end.line,
        endColumn: loc.end.col,
      }
    : { startLine: 1 };
  const artifactLocation = sarifArtifactLocation(loc?.file, repoRoot);
  return {
    physicalLocation: { artifactLocation, region },
    ...(label ? { message: { text: label } } : {}),
  };
};

/** The schema wants related locations to be unique, and one macro call can
 *  be the place of several relations. */
const uniqueLocations = (
  locations: readonly SarifLocation[],
): readonly SarifLocation[] => [
  ...new Map(locations.map((l) => [JSON.stringify(l), l])).values(),
];

const violationToResult = (
  v: CheckViolation,
  ruleIndex: ReadonlyMap<string, number>,
  repoRoot: string,
): SarifResult => {
  const fp = fingerprint(v);
  const relatedLocations = uniqueLocations(
    (v.relatedLocations ?? []).map((r) =>
      buildSarifLocation(r.sourceLocation, repoRoot, r.message),
    ),
  );
  return {
    ruleId: v.ruleId,
    ...(ruleIndex.has(v.ruleId) ? { ruleIndex: ruleIndex.get(v.ruleId) } : {}),
    // SARIF level vocabulary is error|warning|note|none — map the JSON
    // contract's `info` onto SARIF `note`.
    level: v.severity === "info" ? "note" : v.severity,
    message: { text: `${v.target}: ${v.message}` },
    locations: [buildSarifLocation(v.sourceLocation, repoRoot)],
    ...(relatedLocations.length > 0 ? { relatedLocations } : {}),
    partialFingerprints: {
      primaryLocationLineHash: fp,
      aactViolationHash: fp,
    },
    properties: { targetKind: v.targetKind },
  };
};

/**
 * Map a `check` envelope to a SARIF v2.1.0 log. Only the violations
 * become SARIF `results` — fixes, suggestedFixes, and diagnostics
 * (rule-load issues etc.) are out of SARIF's scope: SARIF describes
 * "what's wrong", not "how to fix" or "tool errors".
 *
 * The `tool.driver.rules[]` catalogue lists the 8 built-ins. Custom
 * rules' violations still surface (SARIF accepts a `ruleId` without
 * a descriptor), they just don't carry a description or helpUri.
 */
export const checkSarifAdapter: SarifAdapter<CheckData> = (envelope) => {
  const rules = buildRuleCatalogue(ruleRegistry);
  const indexMap = ruleIndexMap(ruleRegistry);
  const repoRoot = computeRepoRoot();
  const results = envelope.data.violations.map((v) =>
    violationToResult(v, indexMap, repoRoot),
  );
  const log: SarifLog = {
    $schema: SARIF_SCHEMA_URI,
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "aact",
            version: envelope.meta.aactVersion,
            informationUri: AACT_INFO_URI,
            rules,
          },
        },
        // `SourcePosition.col` counts UTF-16 code units.
        columnKind: "utf16CodeUnits",
        // Declare SRCROOT so consumers can resolve any relative
        // `artifactLocation.uri` back to an absolute path.
        originalUriBaseIds: {
          SRCROOT: { uri: srcRootUri(repoRoot) },
        },
        results,
      },
    ],
  };
  return log;
};
