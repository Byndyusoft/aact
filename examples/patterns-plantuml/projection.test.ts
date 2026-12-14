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
function possibleWaitPath(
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
      // Message delivery and the caller's dependency on a result are separate.
      // Only a declared break in the wait chain can prune this branch.
      if (hasMode(edge, "no-wait")) continue;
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
    const path = possibleWaitPath(model, start, "carrier");
    if (path) issues.push(path.join(" -> "));
  }
  return issues;
}

describe("Local projection", () => {
  it("reads local estimates and refreshes them independently", () => {
    expect(hasLink(delivery, "carrier_adapter", "updates", "no-wait")).toBe(
      true,
    );
    expect(projectionIssues(delivery)).toEqual([]);
  });

  it("reports the whole path even if the carrier is hidden behind an adapter", () => {
    const fallback = withExtraLink(
      delivery,
      "delivery_time",
      "carrier_adapter",
      "waits-for-reply",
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

  it("follows a request through a queue when the page awaits the reply", () => {
    // Separate queues carry the request and its correlated reply.
    const queue = (name: string) => ({
      ...required(delivery, "updates"),
      name,
      label: name,
      relations: [],
    });
    let model: Model = {
      ...delivery,
      elements: {
        ...delivery.elements,
        requests: queue("requests"),
        replies: queue("replies"),
      },
    };
    model = withExtraLink(
      model,
      "delivery_time",
      "requests",
      "async",
      "waits-for-reply",
    );
    model = withExtraLink(model, "requests", "carrier_adapter", "async");
    model = withExtraLink(
      model,
      "carrier_adapter",
      "replies",
      "async",
      "no-wait",
    );
    model = withExtraLink(model, "replies", "delivery_time", "async");

    expect(aclRule.check(model)).toEqual([]);
    expect(projectionIssues(model)).toEqual([
      "storefront -> delivery_time -> requests -> carrier_adapter -> carrier",
      "delivery_time -> requests -> carrier_adapter -> carrier",
    ]);
  });

  it.each([
    { tags: ["async"] },
    { tags: ["async", "no-wait", "waits-for-reply"] },
  ])("keeps a possible dependency for ambiguous tags $tags", ({ tags }) => {
    const model = withExtraLink(
      delivery,
      "delivery_time",
      "carrier_adapter",
      ...tags,
    );
    expect(projectionIssues(model)).toContain(
      "delivery_time -> carrier_adapter -> carrier",
    );
  });

  it("stops at explicitly independent work and terminates on cycles", () => {
    const cycle = withExtraLink(delivery, "delivery_time", "storefront");
    const asyncUpdate = withExtraLink(
      cycle,
      "delivery_time",
      "carrier_adapter",
      "async",
      "no-wait",
    );
    expect(projectionIssues(asyncUpdate)).toEqual([]);
  });

  it("does not accept an isolated local copy with no updates", () => {
    expect(projectionIssues(withLinks(delivery, "updater", []))).toEqual([
      "missing updater -> estimate_repo (rw)",
    ]);
  });
});
