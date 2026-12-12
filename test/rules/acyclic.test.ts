import { acyclicRule } from "../../src/rules";
import { makeModel } from "../helpers/makeModel";

describe("acyclicRule.check", () => {
  it("names the shortest cycle through each element, in edge direction", () => {
    // a → b → a is shorter than a → c → d → a; both start at a.
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "c" }, { to: "b" }] },
        { name: "b", relations: [{ to: "a" }] },
        { name: "c", relations: [{ to: "d" }] },
        { name: "d", relations: [{ to: "a" }] },
      ],
    });
    const byTarget = new Map(
      acyclicRule.check(model).map((v) => [v.target, v]),
    );
    expect(byTarget.get("a")?.message).toBe(
      "participates in a dependency cycle: a → b → a",
    );
    expect(byTarget.get("c")?.message).toBe(
      "participates in a dependency cycle: c → d → a → c",
    );
    // Related locations walk the loop itself, not every outgoing edge.
    expect(byTarget.get("a")?.relatedLocations?.map((r) => r.message)).toEqual([
      "relation: a → b",
      "relation: b → a",
    ]);
  });

  it("returns no violations for acyclic graph", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "c" }] },
        { name: "c" },
      ],
    });
    expect(acyclicRule.check(model)).toHaveLength(0);
  });

  it("detects self-loop", () => {
    const model = makeModel({
      elements: [{ name: "a", relations: [{ to: "a" }] }],
    });
    const v = acyclicRule.check(model);
    expect(v.length).toBeGreaterThan(0);
    expect(v[0].target).toBe("a");
  });

  it("detects 2-cycle", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model).length).toBeGreaterThan(0);
  });

  it("detects 3-cycle", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b" }] },
        { name: "b", relations: [{ to: "c" }] },
        { name: "c", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model)).toHaveLength(3);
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

  it("a sync cycle between our containers is still reported", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b", tags: ["sync"] }] },
        { name: "b", relations: [{ to: "a" }] },
        { name: "p", kind: "Person", relations: [{ to: "a" }] },
      ],
    });
    expect(acyclicRule.check(model).map((v) => v.target)).toEqual(["a", "b"]);
  });

  it("documents the exclusions in its metadata", () => {
    expect(acyclicRule.description).toContain("async");
    expect(acyclicRule.rationale).toContain("tagged `async`");
  });
});
