import type {
  DiffChange,
  Element,
  Model,
} from "../../packages/view/ui/src/types";
import { unionModel } from "../../packages/view/ui/src/union";

const el = (
  name: string,
  relations: { to: string; technology?: string }[] = [],
): Element => ({
  name,
  label: name,
  kind: "Container",
  external: false,
  tags: [],
  relations: relations.map((r) => ({ ...r, tags: [] })),
});

const removed = (entity: "element" | "boundary", name: string): DiffChange =>
  ({
    entity,
    name,
    action: "removed",
    severity: "structural",
    address: name,
    fields: [],
  }) as unknown as DiffChange;

const baseline: Model = {
  elements: {
    api: el("api", [{ to: "acl" }, { to: "db", technology: "SQL" }]),
    acl: el("acl", [{ to: "pay" }]),
    db: el("db"),
    pay: el("pay"),
    legacy: el("legacy", [{ to: "api" }]),
  },
  boundaries: {
    shop: {
      name: "shop",
      label: "Shop",
      kind: "System",
      tags: [],
      elementNames: ["api", "acl", "db"],
      boundaryNames: ["old"],
    },
    old: {
      name: "old",
      label: "Old",
      kind: "Container",
      tags: [],
      elementNames: ["legacy"],
      boundaryNames: [],
    },
  },
  rootBoundaryNames: ["shop"],
};

const current: Model = {
  elements: { api: el("api"), db: el("db"), pay: el("pay") },
  boundaries: {
    shop: {
      ...baseline.boundaries.shop,
      elementNames: ["api", "db"],
      boundaryNames: [],
    },
  },
  rootBoundaryNames: ["shop"],
};

describe("aact view diff — drawing removed items", () => {
  it("returns the current model untouched when nothing was removed", () => {
    expect(unionModel(current, baseline, [])).toBe(current);
  });

  it("puts removed elements and boundaries back under their old parent", () => {
    const u = unionModel(current, baseline, [
      removed("element", "acl"),
      removed("boundary", "old"),
      removed("element", "legacy"),
      {
        entity: "relation",
        from: "api",
        to: "db",
        action: "removed",
        severity: "structural",
        address: "api->db",
        fields: [],
      } as unknown as DiffChange,
    ]);
    expect(u.boundaries.shop.elementNames).toEqual(["api", "db", "acl"]);
    expect(u.boundaries.shop.boundaryNames).toEqual(["old"]);
    expect(u.boundaries.old.elementNames).toEqual(["legacy"]);
    // Removed elements keep their relations; current ones regain removed links.
    expect(u.elements.acl.relations.map((r) => r.to)).toEqual(["pay"]);
    expect(u.elements.legacy.relations.map((r) => r.to)).toEqual(["api"]);
    expect(u.elements.api.relations.map((r) => r.to).sort()).toEqual([
      "acl",
      "db",
    ]);
    // The current model is not mutated.
    expect(current.elements.api.relations).toEqual([]);
    expect(current.boundaries.shop.elementNames).toEqual(["api", "db"]);
  });

  it("puts orphans at the top level and skips names it cannot find", () => {
    const u = unionModel(
      { ...current, boundaries: {}, rootBoundaryNames: [] },
      baseline,
      [removed("boundary", "old"), removed("element", "ghost")],
    );
    expect(u.rootBoundaryNames).toEqual(["old"]);
    expect(u.elements.ghost).toBeUndefined();
  });
});

it("puts back relations of removed and remaining boundaries", () => {
  const rel = (to: string) => ({ to, tags: [] });
  const before: Model = {
    ...baseline,
    boundaries: {
      ...baseline.boundaries,
      shop: { ...baseline.boundaries.shop, relations: [rel("pay")] },
      old: { ...baseline.boundaries.old, relations: [rel("db")] },
    },
  };
  const gone = {
    entity: "relation",
    from: "shop",
    to: "pay",
    action: "removed",
  } as unknown as DiffChange;
  const u = unionModel(current, before, [removed("boundary", "old"), gone]);
  expect(u.boundaries.shop.relations?.map((r) => r.to)).toEqual(["pay"]);
  expect(u.boundaries.old.relations?.map((r) => r.to)).toEqual(["db"]);
  expect(current.boundaries.shop.relations).toBeUndefined();
});
