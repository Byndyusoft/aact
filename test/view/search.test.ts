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
      relations: [
        {
          to: "orders_db",
          description: "Reads and writes",
          technology: "SQL",
          tags: [],
        },
        { to: "billing", tags: [] },
      ],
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

const names = (q: string) =>
  searchModel(model, q).map((h) =>
    h.kind === "relation" ? `${h.from}->${h.to}` : h.name,
  );

describe("aact view search", () => {
  it("groups hits by C4 type, prefix matches first within a group", () => {
    const hits = searchModel(model, "orders");
    expect(hits.map((h) => h.group)).toEqual([
      "Software systems",
      "Software systems",
      "Containers",
      "Containers",
      "Relationships",
      "Relationships",
    ]);
    expect(names("orders")).toEqual([
      "orders",
      "billing",
      "orders_api",
      "orders_db",
      // Ends in the label beat a match on the ends alone.
      "orders_api->billing",
      "orders_api->orders_db",
    ]);
    expect(hits[3]).toMatchObject({
      kind: "element",
      typeLine: "Container: PostgreSQL",
      within: "Orders",
      match: [0, 6],
    });
    expect(hits[0]).toMatchObject({ kind: "boundary", within: "" });
    expect(hits[1]).toMatchObject({ match: [12, 18] });
  });

  it("finds relationships by description, technology or their ends", () => {
    expect(names("sql")).toEqual(["orders_api->orders_db"]);
    const [bare, described] = searchModel(model, "orders api").filter(
      (h) => h.kind === "relation",
    );
    expect(described).toMatchObject({
      label: "Reads and writes",
      typeLine: "SQL",
      within: "Orders API → Orders DB",
      match: null,
    });
    expect(bare).toMatchObject({
      label: "Orders API → Billing for orders",
      within: "",
    });
  });

  it("finds by id when the label does not match", () => {
    expect(searchModel(model, "x9").map((h) => h.label)).toEqual(["Gateway"]);
    expect(names("orders db")).toEqual(["orders_db", "orders_api->orders_db"]);
  });

  it("returns nothing for an empty query", () => {
    expect(searchModel(model, "   ")).toEqual([]);
  });
});
