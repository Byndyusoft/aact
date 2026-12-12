import { searchModel } from "../../packages/view/ui/src/search";
import type { Model } from "../../packages/view/ui/src/types";

const model = {
  elements: {
    orders_api: {
      name: "orders_api",
      label: "Orders API",
      kind: "Container",
      external: false,
      tags: [],
      relations: [],
    },
    orders_db: {
      name: "orders_db",
      label: "Orders DB",
      kind: "ContainerDb",
      technology: "PostgreSQL",
      external: false,
      tags: [],
      relations: [],
    },
    billing: {
      name: "billing",
      label: "Billing for orders",
      kind: "System",
      external: true,
      tags: [],
      relations: [],
    },
    x9: {
      name: "x9",
      label: "Gateway",
      kind: "Container",
      external: false,
      tags: [],
      relations: [],
    },
  },
  boundaries: {
    orders: {
      name: "orders",
      label: "Orders",
      kind: "System",
      tags: [],
      elementNames: ["orders_api", "orders_db"],
      boundaryNames: [],
    },
  },
  rootBoundaryNames: ["orders"],
} as unknown as Model;

describe("aact view search", () => {
  it("matches every word against label or id, prefix matches first", () => {
    const hits = searchModel(model, "orders");
    expect(hits.map((h) => h.name)).toEqual([
      "orders_api",
      "orders_db",
      "orders",
      "billing",
    ]);
    expect(hits[1]).toMatchObject({
      kind: "element",
      typeLine: "Container: PostgreSQL",
      path: "Orders",
    });
    expect(hits[2]).toMatchObject({
      kind: "boundary",
      typeLine: "Software System",
      path: "",
    });
  });

  it("finds by id when the label does not match, and ranks it last", () => {
    expect(searchModel(model, "x9").map((h) => h.label)).toEqual(["Gateway"]);
    expect(searchModel(model, "orders db").map((h) => h.name)).toEqual([
      "orders_db",
    ]);
  });

  it("returns nothing for an empty query", () => {
    expect(searchModel(model, "   ")).toEqual([]);
  });
});
