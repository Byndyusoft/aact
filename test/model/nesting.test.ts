import { boundaryEnd, nestingOf } from "../../src/model";
import type { BoundarySpec, ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const shop = (
  relations: BoundarySpec["relations"],
  extra: { elements?: ElementSpec[]; boundaries?: BoundarySpec[] } = {},
) =>
  makeModel({
    elements: [
      { name: "web" },
      { name: "ctl", kind: "Component" },
      { name: "crmApi" },
      ...(extra.elements ?? []),
    ],
    boundaries: [
      {
        name: "shop",
        kind: "System",
        elementNames: ["web"],
        boundaryNames: ["api"],
        relations,
      },
      { name: "api", kind: "Container", elementNames: ["ctl"] },
      { name: "crm", kind: "System", elementNames: ["crmApi"] },
      ...(extra.boundaries ?? []),
    ],
  });

describe("nestingOf", () => {
  it("knows the ancestors, innermost first", () => {
    const nesting = nestingOf(shop([]));
    expect(nesting.ancestorsOf("ctl")).toEqual(["api", "shop"]);
    expect(nesting.ancestorsOf("nobody")).toEqual([]);
  });

  it("is computed once per model", () => {
    const model = shop([]);
    expect(nestingOf(model)).toBe(nestingOf(model));
  });

  it("calls a relation detailed only when a more precise one exists", () => {
    const alone = shop([{ to: "crm" }]);
    const [relation] = alone.boundaries.shop.relations!;
    expect(nestingOf(alone).isDetailed("shop", relation)).toBe(false);

    const both = shop([{ to: "crm" }], {
      elements: [{ name: "job", relations: [{ to: "crmApi" }] }],
      boundaries: [{ name: "jobs", kind: "Container", elementNames: ["job"] }],
    });
    // `job` sits outside `shop`, so it details nothing.
    expect(
      nestingOf(both).isDetailed("shop", both.boundaries.shop.relations![0]),
    ).toBe(false);
  });

  it("is detailed by a relation that is precise on one side only", () => {
    const model = makeModel({
      elements: [{ name: "web", relations: [{ to: "crm" }] }, { name: "c" }],
      boundaries: [
        {
          name: "shop",
          kind: "System",
          elementNames: ["web"],
          relations: [{ to: "crm" }],
        },
        { name: "crm", kind: "System", elementNames: ["c"] },
      ],
    });
    const nesting = nestingOf(model);
    const isDetailed = (from: "shop" | "web") =>
      nesting.isDetailed(
        from,
        (model.boundaries[from] ?? model.elements[from]).relations![0],
      );
    expect(isDetailed("shop")).toBe(true);
    expect(isDetailed("web")).toBe(false);
  });

  it("calls a boundary external when everything inside is", () => {
    const model = makeModel({
      elements: [
        { name: "a", external: true },
        { name: "b", external: true },
        { name: "c" },
      ],
      boundaries: [
        { name: "ext", elementNames: ["a"] },
        { name: "mixed", elementNames: ["b", "c"] },
        { name: "empty" },
      ],
    });
    const nesting = nestingOf(model);
    const external = Object.values(model.boundaries).filter((b) =>
      nesting.isExternal(b),
    );
    expect(external.map((b) => b.name)).toEqual(["ext"]);
  });

  it("survives cyclic and self nesting", () => {
    const model = makeModel({
      elements: [{ name: "x" }],
      boundaries: [
        { name: "a", boundaryNames: ["b", "a"], elementNames: ["x"] },
        { name: "b", boundaryNames: ["a", "ghost"] },
      ],
    });
    const nesting = nestingOf(model);
    expect(nesting.ancestorsOf("x")).toEqual(["a", "b"]);
    expect(nesting.elementsIn(model.boundaries.a).map((e) => e.name)).toEqual([
      "x",
    ]);
  });

  it("lets an element win over a boundary of the same name", () => {
    const model = makeModel({
      elements: [
        { name: "shop" },
        { name: "web", relations: [{ to: "shop" }] },
      ],
      boundaries: [{ name: "shop", elementNames: ["web", "shop"] }],
    });
    expect(boundaryEnd(model, "shop")).toBeUndefined();
    expect(model.elements.web.relations).toHaveLength(1);
  });
});
