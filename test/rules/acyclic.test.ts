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
