import { fc, test } from "@fast-check/vitest";

import { acyclicRule } from "../../src/rules";
import { makeModel } from "../helpers/makeModel";

describe("acyclicRule.check", () => {
  it("one violation per tangle: the shortest cycle plus the other members", () => {
    // a → b → a is shorter than a → c → d → a; all four are one SCC.
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "c" }, { to: "b" }] },
        { name: "b", relations: [{ to: "a" }] },
        { name: "c", relations: [{ to: "d" }] },
        { name: "d", relations: [{ to: "a" }] },
      ],
    });
    const violations = acyclicRule.check(model);
    expect(violations).toHaveLength(1);
    expect(violations[0].target).toBe("a");
    expect(violations[0].message).toBe(
      "participates in a dependency cycle: a → b → a; 4 elements depend on each other: a, b, c, d",
    );
    // Related locations walk the loop itself, not every outgoing edge.
    expect(violations[0].relatedLocations?.map((r) => r.message)).toEqual([
      "relation: a → b",
      "relation: b → a",
    ]);
  });

  it("separate cycles are separate violations", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "a" }, { to: "c" }] },
        { name: "c", relations: [{ to: "d" }] },
        { name: "d", relations: [{ to: "c" }] },
        { name: "s", relations: [{ to: "s" }] },
        { name: "free", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model).map((v) => v.message)).toEqual([
      "participates in a dependency cycle: a → b → a",
      "participates in a dependency cycle: c → d → c",
      "participates in a dependency cycle: s → s",
    ]);
  });

  it("shortens a long ring and caps its related locations", () => {
    const n = 300;
    const model = makeModel({
      elements: Array.from({ length: n }, (_, i) => ({
        name: `e${i}`,
        relations: [{ to: `e${(i + 1) % n}` }],
      })),
    });
    const violations = acyclicRule.check(model);
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toBe(
      "participates in a dependency cycle: e0 → e1 → e2 → … (300 elements) → e299 → e0",
    );
    expect(violations[0].relatedLocations).toHaveLength(25);
  });

  it("shortens a long member list", () => {
    // Hub-and-spokes: every spoke cycles through the hub, the shortest
    // loop is hub → s00 → hub, the other 11 members are listed.
    const spokes = Array.from(
      { length: 12 },
      (_, i) => `s${String(i).padStart(2, "0")}`,
    );
    const model = makeModel({
      elements: [
        { name: "hub", relations: spokes.map((to) => ({ to })) },
        ...spokes.map((name) => ({ name, relations: [{ to: "hub" }] })),
      ],
    });
    const [v] = acyclicRule.check(model);
    expect(v.message).toBe(
      "participates in a dependency cycle: hub → s00 → hub; 13 elements depend on each other: hub, s00, s01, s02, s03, s04, s05, s06, s07, s08, … (3 more)",
    );
  });

  it("handles a deep chain without recursion", () => {
    const n = 20_000;
    const model = makeModel({
      elements: Array.from({ length: n }, (_, i) => ({
        name: `e${i}`,
        relations: i + 1 < n ? [{ to: `e${i + 1}` }] : [],
      })),
    });
    expect(acyclicRule.check(model)).toEqual([]);
  });

  it("detects 3-cycle", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "c" }] },
        { name: "c", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model)).toHaveLength(1);
  });

  it("dangling relation does not crash", () => {
    const model = makeModel({
      elements: [{ name: "a", relations: [{ to: "nonexistent" }] }],
    });
    expect(acyclicRule.check(model)).toHaveLength(0);
  });
});

describe("acyclicRule — only our own software, async breaks cycles", () => {
  it("a loop through a Person and an external system is not a cycle", () => {
    // customer → spa → api → email (ext) → customer: the e-mail reaching
    // the customer doesn't make our services depend on each other.
    const model = makeModel({
      elements: [
        { name: "customer", kind: "Person", relations: [{ to: "spa" }] },
        { name: "spa", relations: [{ to: "api" }] },
        { name: "api", relations: [{ to: "email" }] },
        {
          name: "email",
          kind: "System",
          external: true,
          relations: [{ to: "customer" }],
        },
      ],
    });
    expect(acyclicRule.check(model)).toEqual([]);
  });

  it("a loop through an external system alone is not a cycle either", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "ext" }] },
        { name: "ext", external: true, relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model)).toEqual([]);
  });

  it("a relation tagged async (any case) breaks the cycle", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "a", tags: ["Async"] }] },
      ],
    });
    expect(acyclicRule.check(model)).toEqual([]);
  });

  test.prop([fc.option(fc.boolean(), { nil: undefined })])(
    "async relations count only with includeAsync (default false)",
    (includeAsync) => {
      const model = makeModel({
        elements: [
          { name: "orders", relations: [{ to: "billing", tags: ["async"] }] },
          { name: "billing", relations: [{ to: "orders", tags: ["async"] }] },
        ],
      });
      expect(
        acyclicRule.check(model, { includeAsync }).map((v) => v.message),
      ).toEqual(
        includeAsync
          ? ["participates in a dependency cycle: billing → orders → billing"]
          : [],
      );
    },
  );

  it("includeAsync sees ping-pong through a broker, still not people / external systems", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "broker", tags: ["async"] }] },
        {
          name: "broker",
          kind: "ContainerQueue",
          relations: [
            { to: "a", tags: ["async"] },
            { to: "b", tags: ["async"] },
          ],
        },
        { name: "b", relations: [{ to: "broker", tags: ["async"] }] },
        { name: "c", relations: [{ to: "ext", tags: ["async"] }] },
        {
          name: "ext",
          external: true,
          relations: [{ to: "c", tags: ["async"] }],
        },
      ],
    });
    expect(
      acyclicRule.check(model, { includeAsync: true }).map((v) => v.message),
    ).toEqual([
      "participates in a dependency cycle: a → broker → a; 3 elements depend on each other: a, b, broker",
    ]);
  });

  it("a sync cycle between our containers is still reported", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b", tags: ["sync"] }] },
        { name: "b", relations: [{ to: "a" }] },
        { name: "p", kind: "Person", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model).map((v) => v.target)).toEqual(["a"]);
  });

  it("documents the exclusions in its metadata", () => {
    expect(acyclicRule.description).toContain("async");
    expect(acyclicRule.rationale).toContain("tagged `async`");
  });
});
