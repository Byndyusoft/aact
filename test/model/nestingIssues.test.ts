import type { ModelBuildInput } from "../../src/model";
import { buildModel } from "../../src/model";
import type { BoundarySpec, ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

/** `makeModel` hides the issues; build the same input again to see them. */
const issuesOf = (elements: ElementSpec[], boundaries: BoundarySpec[]) => {
  const model = makeModel({ elements, boundaries });
  const input: ModelBuildInput = {
    elements: Object.values(model.elements),
    boundaries: Object.values(model.boundaries),
    rootBoundaryNames: model.rootBoundaryNames,
  };
  return buildModel(input).issues;
};

const SHOP: BoundarySpec = {
  name: "shop",
  kind: "System",
  elementNames: ["web"],
};
const hint = (boundary: string, from: string, to: string) => ({
  kind: "relations-not-detailed",
  boundary,
  relations: [{ from, to }],
});

describe("relations-not-detailed", () => {
  it.each<[string, ElementSpec, boolean]>([
    ["a person", { name: "x", kind: "Person" }, true],
    ["an external system", { name: "x", kind: "System", external: true }, true],
    ["another system of ours", { name: "x", kind: "System" }, false],
  ])("on a call from %s", (_, caller, hinted) => {
    const issues = issuesOf(
      [{ ...caller, relations: [{ to: "shop" }] }, { name: "web" }],
      [SHOP],
    );
    expect(issues).toEqual(hinted ? [hint("shop", "x", "shop")] : []);
  });

  it("asks a neighbour in the same system, not one in another", () => {
    const issues = issuesOf(
      [
        { name: "web", relations: [{ to: "api" }] },
        { name: "crmApi", relations: [{ to: "api" }] },
        { name: "ctl", kind: "Component" },
      ],
      [
        { ...SHOP, boundaryNames: ["api"] },
        { name: "api", kind: "Container", elementNames: ["ctl"] },
        { name: "crm", kind: "System", elementNames: ["crmApi"] },
      ],
    );
    expect(issues).toEqual([hint("api", "web", "api")]);
  });

  it("never asks about the inside of an external system", () => {
    const issues = issuesOf(
      [
        { name: "web", relations: [{ to: "stripe" }] },
        { name: "s", external: true },
      ],
      [
        SHOP,
        {
          name: "stripe",
          kind: "System",
          elementNames: ["s"],
          relations: [{ to: "web" }],
        },
      ],
    );
    expect(issues).toEqual([]);
  });

  it("leaves plain groupings alone", () => {
    const issues = issuesOf(
      [
        { name: "u", kind: "Person", relations: [{ to: "zone" }] },
        { name: "a" },
      ],
      [{ name: "zone", kind: "Enterprise", elementNames: ["a"] }],
    );
    expect(issues).toEqual([]);
  });
});

describe("relations of boundaries — other checks", () => {
  it("reports a self-relation and an unknown target", () => {
    const issues = issuesOf(
      [{ name: "web" }],
      [{ ...SHOP, relations: [{ to: "shop" }, { to: "ghost" }] }],
    );
    expect(issues).toContainEqual({ kind: "self-relation", element: "shop" });
    expect(issues).toContainEqual({
      kind: "dangling-relation",
      from: "shop",
      to: "ghost",
    });
  });

  it("keeps the model free of an empty `relations`", () => {
    const { model } = buildModel({
      elements: [],
      boundaries: [
        {
          name: "b",
          label: "b",
          kind: "System",
          tags: [],
          elementNames: [],
          boundaryNames: [],
          relations: [],
        },
      ],
      rootBoundaryNames: ["b"],
    });
    expect(model.boundaries.b).not.toHaveProperty("relations");
  });
});
