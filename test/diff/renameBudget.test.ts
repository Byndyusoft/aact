import { fc, test as propTest } from "@fast-check/vitest";

import type { Change, ElementChange } from "../../src/diff";
import { computeDiff, DEFAULT_RENAME_PAIR_BUDGET } from "../../src/diff";
import type { Model } from "../../src/model";
import { makeModel } from "../helpers/makeModel";

const SIDE = { source: "x", format: "plantuml" } as const;

// Two renames in one kind: `ordersApi` keeps its label (exact-identifier
// match), `billing` → `billingService` changes both name and label
// (fuzzy only). Plus a Db rename in its own kind bucket.
const baseline = makeModel({
  elements: [
    { name: "ordersApi", label: "Orders API", technology: "Go" },
    { name: "billing", label: "Billing", technology: "Java" },
    { name: "db", label: "Orders DB", kind: "ContainerDb", technology: "PG" },
  ],
});
const current = makeModel({
  elements: [
    { name: "orders_v2", label: "Orders API", technology: "Go" },
    { name: "billingService", label: "Billing Svc", technology: "Java" },
    {
      name: "ordersDb",
      label: "Orders DB",
      kind: "ContainerDb",
      technology: "PG",
    },
  ],
});

const renames = (a: Model, b: Model, budget?: number) => {
  const data = computeDiff(a, b, SIDE, SIDE, {
    ...(budget === undefined ? {} : { renamePairBudget: budget }),
  });
  return {
    data,
    renamed: data.changes
      .filter(
        (c): c is ElementChange =>
          c.entity === "element" && c.action === "renamed",
      )
      .map((c) => `${c.previousName ?? ""}→${c.name}`)
      .toSorted(),
  };
};

describe("rename detection pair budget", () => {
  it("defaults to the full optimal matcher with no note", () => {
    const { data, renamed } = renames(baseline, current);
    expect(DEFAULT_RENAME_PAIR_BUDGET).toBe(250_000);
    expect(renamed).toEqual([
      "billing→billingService",
      "db→ordersDb",
      "ordersApi→orders_v2",
    ]);
    expect(data.notes).toBeUndefined();
  });

  it("over budget matches exact identifiers only and says so", () => {
    // Budget 0: every bucket is over it on every pass.
    const { data, renamed } = renames(baseline, current, 0);
    expect(renamed).toEqual(["db→ordersDb", "ordersApi→orders_v2"]);
    expect(data.notes).toEqual([
      expect.objectContaining({
        code: "renameDetectionLimited",
        context: { kind: "Container", removed: "2", added: "2", budget: "0" },
      }),
      expect.objectContaining({
        context: expect.objectContaining({ kind: "ContainerDb" }) as unknown,
      }),
    ]);
    expect(data.notes?.[0].message).toContain("Container");
    const actions = data.changes
      .filter(
        (c: Change): c is ElementChange =>
          c.entity === "element" && c.action !== "renamed",
      )
      .map((c) => `${c.action}:${c.name}`)
      .toSorted();
    expect(actions).toEqual(["added:billingService", "removed:billing"]);
  });

  it("re-runs the optimal matcher once the leftovers fit the budget", () => {
    // First pass: Container 2 × 2 = 4 > 3 → exact matches only, noted.
    // Second pass: 1 × 1 leftover fits → the fuzzy rename is found.
    const { data, renamed } = renames(baseline, current, 3);
    expect(renamed).toContain("billing→billingService");
    expect(data.notes?.map((n) => n.context?.kind)).toEqual(["Container"]);
  });

  it("greedy picks the higher-scoring candidate and is order-stable", () => {
    const a = makeModel({
      elements: [
        { name: "a1", label: "Orders", technology: "Go" },
        { name: "a2", label: "Orders", technology: "Java" },
      ],
    });
    const b = makeModel({
      elements: [
        { name: "b1", label: "Orders", technology: "Java" },
        { name: "b2", label: "Orders", technology: "Go" },
      ],
    });
    expect(renames(a, b, 1).renamed).toEqual(["a1→b2", "a2→b1"]);
    expect(renames(a, b).renamed).toEqual(["a1→b2", "a2→b1"]);
  });

  it("reports a boundary bucket over budget too", () => {
    const a = makeModel({
      boundaries: [
        { name: "shop", label: "Shop" },
        { name: "pay", label: "Payments" },
      ],
    });
    const b = makeModel({
      boundaries: [
        { name: "shop_v2", label: "Shop" },
        { name: "payments", label: "Payment" },
      ],
    });
    const data = computeDiff(a, b, SIDE, SIDE, { renamePairBudget: 1 });
    expect(data.notes?.map((n) => n.context?.kind)).toEqual(["System"]);
  });

  propTest.prop([fc.integer({ min: 0, max: 10 })])(
    "the note and the fuzzy rename both follow the budget",
    (budget) => {
      const { data, renamed } = renames(baseline, current, budget);
      // 2 × 2 Container pairs on the first pass, 1 × 1 on the second.
      if (budget >= 4) expect(data.notes).toBeUndefined();
      else expect(data.notes?.length).toBeGreaterThan(0);
      if (budget >= 1) expect(renamed).toContain("billing→billingService");
      else expect(renamed).not.toContain("billing→billingService");
    },
  );
});
