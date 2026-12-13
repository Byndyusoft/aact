import type { Model } from "../../src";
import { aclRule } from "../../src";
import {
  hasLink,
  hasMode,
  loadExample,
  required,
  withExtraLink,
  withLinks,
} from "./model";

let delivery: Model;
beforeAll(async () => {
  delivery = await loadExample("delivery.puml");
});

// A queue of paths makes the failure report show the actual chain of calls.
function synchronousPath(
  model: Model,
  start: string,
  end: string,
): string[] | undefined {
  required(model, end);
  const paths = [[start]];
  const seen = new Set([start]);
  for (const path of paths) {
    const source = path.at(-1)!;
    if (source === end) return path;
    for (const edge of required(model, source).relations) {
      // Treat unlabelled or contradictory links as potentially blocking.
      if (hasMode(edge, "async")) continue;
      if (seen.has(edge.to)) continue;
      seen.add(edge.to);
      paths.push([...path, edge.to]);
    }
  }
  return undefined;
}

function projectionIssues(model: Model) {
  const issues: string[] = [];
  for (const [from, to] of [
    ["storefront", "delivery_time"],
    ["carrier_adapter", "carrier"],
    ["estimate_repo", "estimates"],
  ] as const) {
    if (!hasLink(model, from, to)) issues.push(`missing ${from} -> ${to}`);
  }
  for (const [from, to, mode] of [
    ["delivery_time", "estimate_repo", "ro"],
    ["carrier_adapter", "updates", "async"],
    ["updates", "updater", "async"],
    ["updater", "estimate_repo", "rw"],
  ] as const) {
    if (!hasLink(model, from, to, mode))
      issues.push(`missing ${from} -> ${to} (${mode})`);
  }
  for (const start of ["storefront", "delivery_time"]) {
    const path = synchronousPath(model, start, "carrier");
    if (path) issues.push(path.join(" -> "));
  }
  return issues;
}

describe("Local projection", () => {
  it("reads local estimates and refreshes them independently", () => {
    expect(projectionIssues(delivery)).toEqual([]);
  });

  it("reports the whole path even if the carrier is hidden behind an adapter", () => {
    const fallback = withExtraLink(
      delivery,
      "delivery_time",
      "carrier_adapter",
    );
    expect(aclRule.check(fallback)).toEqual([]);
    expect(projectionIssues(fallback)).toEqual([
      "storefront -> delivery_time -> carrier_adapter -> carrier",
      "delivery_time -> carrier_adapter -> carrier",
    ]);
  });

  it("also checks the storefront for direct calls outside the estimate service", () => {
    const bypass = withExtraLink(delivery, "storefront", "carrier");
    expect(projectionIssues(bypass)).toEqual(["storefront -> carrier"]);
  });

  it("stops at asynchronous links and terminates on cycles", () => {
    const cycle = withExtraLink(delivery, "delivery_time", "storefront");
    const asyncUpdate = withExtraLink(
      cycle,
      "delivery_time",
      "carrier_adapter",
      "async",
    );
    expect(projectionIssues(asyncUpdate)).toEqual([]);
  });

  it("does not accept an isolated local copy with no updates", () => {
    expect(projectionIssues(withLinks(delivery, "updater", []))).toEqual([
      "missing updater -> estimate_repo (rw)",
    ]);
  });
});
