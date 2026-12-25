import type { ModelIssue } from "../../model";
import { issueKindMap, nestingIssueMessage } from "../loadModel";
import type {
  SarifAdapter,
  SarifArtifactLocation,
  SarifLog,
  SarifResult,
} from "../output";
import { AACT_INFO_URI, SARIF_SCHEMA_URI } from "../output/sarifReporter";
import {
  computeRepoRoot,
  sarifArtifactLocation,
  srcRootUri,
} from "../output/sarifUri";
import type { ModelData } from "./model";

/**
 * `aact model --sarif` lets agents and CI emit loader-level
 * problems (dangling refs, duplicate ids, unknown kinds) as
 * SARIF results, separate from rule violations. Useful when the
 * model is malformed enough that `aact check` can't even start —
 * the SARIF output still lands in GitHub Code Scanning so
 * reviewers see what's broken about the source itself.
 *
 * Each `ModelIssue` kind gets its own SARIF rule id under the
 * `model.*` namespace, with a one-line description. We don't pull
 * source locations from issues today (most loader-issue variants
 * don't carry one), so results land without `locations[].region` —
 * GH still surfaces them at the file level.
 */
const ISSUE_DESCRIPTIONS: Record<ModelIssue["kind"], string> = {
  "dangling-relation":
    "Relation target name is not in `model.elements` — typo or missing element",
  "element-in-boundary-not-in-model":
    "Boundary references an element name that wasn't loaded",
  "boundary-not-in-model":
    "Boundary references a child boundary that wasn't loaded",
  "boundary-cycle": "Two or more boundaries form a containment cycle",
  "duplicate-element-name":
    "Two elements share the same name — keys are unique",
  "duplicate-boundary-name":
    "Two boundaries share the same name — keys are unique",
  "duplicate-identifier":
    "Two Structurizr DSL identifiers map to the same element",
  "self-relation": "Element has a relation pointing at itself",
  "relation-to-own-part":
    "Relation between a system or container and something nested in it — dropped",
  "relations-not-detailed":
    "Relations of a system or container that do not say which nested element takes part",
  "unknown-kind":
    "Element declares a kind outside the C4 stdlib (Person / System / Container / Component variants)",
  "loader-warning":
    "Format-specific loader emitted a warning (e.g. obsolete field, unsupported feature, malformed input)",
};

const issueMessage = (i: ModelIssue): string => {
  switch (i.kind) {
    case "dangling-relation": {
      return `Relation "${i.from} → ${i.to}" — target not in model`;
    }
    case "element-in-boundary-not-in-model": {
      return `Boundary "${i.boundary}" references element "${i.element}" not in model`;
    }
    case "boundary-not-in-model": {
      return `Boundary "${i.parent}" references child boundary "${i.child}" not in model`;
    }
    case "boundary-cycle": {
      return `Boundary cycle: ${i.path.join(" → ")}`;
    }
    case "duplicate-element-name": {
      return `Duplicate element name "${i.name}"`;
    }
    case "duplicate-boundary-name": {
      return `Duplicate boundary name "${i.name}"`;
    }
    case "duplicate-identifier": {
      return `Duplicate identifier "${i.identifier}" — two distinct elements`;
    }
    case "self-relation": {
      return `Element "${i.element}" has a relation to itself`;
    }
    case "relation-to-own-part":
    case "relations-not-detailed": {
      return nestingIssueMessage(i);
    }
    case "unknown-kind": {
      return `Element "${i.element}" has unknown kind "${i.raw}"`;
    }
    case "loader-warning": {
      return `[${i.source}:${i.code}] ${i.message}`;
    }
  }
};

const issueToResult = (
  i: ModelIssue,
  artifactLocation: SarifArtifactLocation,
): SarifResult => ({
  // Same id as `aact model --json`'s `diagnostics[].kind` (the camelCase
  // `DiagnosticKind`), so agents key on one vocabulary across JSON and SARIF.
  ruleId: issueKindMap[i.kind],
  level: "warning",
  message: { text: issueMessage(i) },
  locations: [
    {
      physicalLocation: {
        artifactLocation,
        region: { startLine: 1 },
      },
    },
  ],
});

export const modelSarifAdapter: SarifAdapter<ModelData> = (envelope) => {
  const repoRoot = computeRepoRoot();
  const artifactLocation = sarifArtifactLocation(
    envelope.meta.source,
    repoRoot,
  );
  const seenKinds = new Set(envelope.data.issues.map((i) => i.kind));
  const rules = [...seenKinds]
    .toSorted((a, b) => a.localeCompare(b))
    .map((kind) => ({
      id: issueKindMap[kind],
      name: issueKindMap[kind],
      shortDescription: { text: ISSUE_DESCRIPTIONS[kind] },
      helpUri: `${AACT_INFO_URI}#model-validation`,
    }));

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
        originalUriBaseIds: {
          SRCROOT: { uri: srcRootUri(repoRoot) },
        },
        results: envelope.data.issues.map((i) =>
          issueToResult(i, artifactLocation),
        ),
      },
    ],
  };
  return log;
};
