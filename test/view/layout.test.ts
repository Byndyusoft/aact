import { roundedPath } from "../../packages/view/ui/src/geometry";
import type { EdgeData } from "../../packages/view/ui/src/layout";
import {
  ancestorsOf,
  childCountLabel,
  drillScope,
  edgeLines,
  elementIdentity,
  elementShape,
  elementTypeLine,
  labelSize,
  layoutDrill,
  layoutFlat,
  layoutNested,
  layoutScope,
  pickByAspect,
  sliceModel,
  withoutTechnology,
} from "../../packages/view/ui/src/layout";
import type {
  Boundary,
  Element,
  Model,
} from "../../packages/view/ui/src/types";

type LaidOut = Awaited<ReturnType<typeof layoutScope>>;
type Edge = LaidOut["edges"][number];
type Node = LaidOut["nodes"][number];

const loc = (line: number) => ({
  file: "/ws/workspace.dsl",
  start: { line, col: 9 },
  end: { line, col: 30 },
});

const el = (
  name: string,
  kind: Element["kind"],
  relations: Element["relations"] = [],
  extra: Partial<Element> = {},
): Element => ({
  name,
  label: name.toUpperCase(),
  kind,
  external: false,
  tags: [],
  relations,
  ...extra,
});

const boundary = (name: string, elementNames: string[]): Boundary => ({
  name,
  label: name,
  kind: "System",
  tags: [],
  elementNames,
  boundaryNames: [],
});

/** customer → orders_api; orders_api → inventory_api twice (two
 *  relations between the same systems); inventory_api → orders_db. */
const model: Model = {
  elements: {
    customer: el("customer", "Person", [
      {
        tags: [],
        to: "orders_api",
        description: "Places orders",
        technology: "HTTPS",
        sourceLocation: loc(10),
      },
    ]),
    orders_api: el("orders_api", "Container", [
      { tags: [], to: "orders_db", technology: "SQL" },
      {
        tags: [],
        to: "inventory_api",
        description: "Reserves stock",
        technology: "HTTP",
        sourceLocation: loc(20),
      },
      {
        tags: [],
        to: "inventory_api",
        description: "Releases stock",
        technology: "gRPC",
        sourceLocation: loc(21),
      },
    ]),
    orders_db: el("orders_db", "ContainerDb", [], { technology: "PostgreSQL" }),
    inventory_api: el("inventory_api", "Container", [
      { tags: [], to: "orders_db", technology: "SQL" },
    ]),
    payment: el("payment", "System", [], { external: true }),
  },
  boundaries: {
    orders: boundary("orders", ["orders_api", "orders_db"]),
    inventory: boundary("inventory", ["inventory_api"]),
  },
  rootBoundaryNames: ["orders", "inventory"],
};

const data = (e: Edge): EdgeData => e.data as EdgeData;
const byId = (edges: readonly Edge[], id: string): Edge => {
  const e = edges.find((x) => x.id === id);
  if (!e)
    throw new Error(`no edge ${id}: ${edges.map((x) => x.id).join(", ")}`);
  return e;
};

describe("aact view layout — C4 notation helpers", () => {
  it("names the element type the C4 way", () => {
    expect(elementTypeLine(model.elements.orders_db)).toBe(
      "Container: PostgreSQL",
    );
    expect(elementTypeLine(model.elements.payment)).toBe(
      "Software System, external",
    );
    expect(
      elementTypeLine(el("q", "ComponentQueue", [], { technology: "Kafka" })),
    ).toBe("Component: Kafka");
  });

  it("drops the technology from a type line on request", () => {
    expect(withoutTechnology("Container: PostgreSQL, external")).toBe(
      "Container, external",
    );
    expect(withoutTechnology("Software System")).toBe("Software System");
  });

  it("maps kinds to identity colour and shape", () => {
    expect(elementIdentity(model.elements.customer)).toBe("person");
    expect(elementIdentity(el("x", "Person", [], { external: true }))).toBe(
      "external",
    );
    expect(elementIdentity(model.elements.payment)).toBe("external");
    expect(elementIdentity(el("s", "SystemDb"))).toBe("system");
    expect(elementIdentity(el("c", "ComponentQueue"))).toBe("component");
    expect(elementShape("Person")).toBe("person");
    expect(elementShape("SystemDb")).toBe("db");
    expect(elementShape("ContainerQueue")).toBe("queue");
    expect(elementShape("Component")).toBe("box");
  });

  it("counts boundary children with the right noun", () => {
    expect(childCountLabel("System", 1)).toBe("1 container");
    expect(childCountLabel("System", 3)).toBe("3 containers");
    expect(childCountLabel("Container", 2)).toBe("2 components");
    expect(childCountLabel("Enterprise", 4)).toBe("4 systems");
  });

  it("labels one relation with its own text and several with a count", () => {
    expect(
      edgeLines([
        { from: "a", to: "b", description: "Calls", technology: "HTTP" },
      ]),
    ).toEqual(["Calls", "[HTTP]"]);
    expect(edgeLines([{ from: "a", to: "b" }])).toEqual([]);
    expect(
      edgeLines([
        { from: "a", to: "b", technology: "HTTP" },
        { from: "a", to: "c", technology: "HTTP" },
        { from: "a", to: "d", technology: "gRPC" },
      ]),
    ).toEqual(["3 relationships", "[HTTP, gRPC]"]);
    expect(labelSize([])).toEqual({ width: 0, height: 0 });
    expect(labelSize(["x".repeat(200)]).width).toBe(180);
    expect(labelSize(["a", "b"]).height).toBe(34);
  });
});

describe("aact view layout — relation cascade", () => {
  it("rolls container relations up to the visible systems at the landscape", () => {
    const scope = sliceModel(model, [{ kind: "landscape" }]);
    expect(scope.boundaries.map((b) => b.name)).toEqual([
      "orders",
      "inventory",
    ]);
    expect(scope.elements.map((e) => e.name)).toEqual(["customer", "payment"]);
    const toInventory = scope.relations.find(
      (r) => r.from === "orders" && r.to === "inventory",
    );
    expect(toInventory?.relations.map((r) => r.description)).toEqual([
      "Reserves stock",
      "Releases stock",
    ]);
    // Direction is kept: inventory → orders is its own edge.
    expect(
      scope.relations.some((r) => r.from === "inventory" && r.to === "orders"),
    ).toBe(true);
    // orders_api → orders_db ends inside one collapsed system: hidden.
    expect(
      scope.relations.some((r) => r.from === "orders" && r.to === "orders"),
    ).toBe(false);
  });

  it("shows a boundary's own children when drilled in", () => {
    const scope = sliceModel(model, [
      { kind: "landscape" },
      { kind: "boundary", name: "orders" },
    ]);
    expect(scope.elements.map((e) => e.name)).toEqual([
      "orders_api",
      "orders_db",
    ]);
    expect(scope.relations).toEqual([
      expect.objectContaining({
        from: "orders_api",
        to: "orders_db",
        crossBoundary: false,
      }),
    ]);
    expect(sliceModel(model, [{ kind: "boundary", name: "missing" }])).toEqual({
      boundaries: [],
      elements: [],
      relations: [],
    });
  });

  it("routes every edge with ELK and places its label", async () => {
    const result = await layoutScope(
      sliceModel(model, [{ kind: "landscape" }]),
    );
    const edge = byId(result.edges, "b:orders->b:inventory");
    expect(edge.type).toBe("c4");
    expect(data(edge).lines).toEqual(["2 relationships", "[HTTP, gRPC]"]);
    expect(data(edge).points?.length).toBeGreaterThanOrEqual(2);
    expect(data(edge).labelBox?.width).toBeGreaterThan(0);
    // Nodes carry fixed dimensions so xyflow never hides them to re-measure.
    for (const n of result.nodes) expect(n.width).toBeGreaterThan(0);
    const person = result.nodes.find((n) => n.id === "e:customer")!;
    expect(person.height).toBeGreaterThan(
      result.nodes.find((n) => n.id === "e:payment")!.height!,
    );
  });

  it("re-attaches relations to the deepest visible node when expanding", async () => {
    const result = await layoutNested(model, new Set(["orders"]));
    const ids = result.edges.map((e) => e.id).sort();
    expect(ids).toEqual(
      [
        "e:customer->e:orders_api",
        "e:orders_api->e:orders_db",
        "e:orders_api->b:inventory",
        "b:inventory->e:orders_db",
      ].sort(),
    );
    const api = result.nodes.find((n) => n.id === "e:orders_api")!;
    expect(api.parentId).toBe("b:orders");
    expect(
      (
        result.nodes.find((n) => n.id === "b:orders")!.data as {
          expanded: boolean;
        }
      ).expanded,
    ).toBe(true);
    // Routes are in root coordinates even for edges inside a boundary.
    const inner = data(byId(result.edges, "e:orders_api->e:orders_db"));
    expect(inner.points?.[0]?.x).toBeGreaterThan(api.position.x);
  });

  it("lays Flat out in the direction that fits the canvas best", async () => {
    const wide = await layoutFlat(model, 4);
    const tall = await layoutFlat(model, 0.25);
    const extent = (nodes: readonly Node[]) => {
      const top = nodes.filter((n) => !n.parentId);
      return {
        w: Math.max(...top.map((n) => n.position.x + (n.width ?? 0))),
        h: Math.max(...top.map((n) => n.position.y + (n.height ?? 0))),
      };
    };
    const a = extent(wide.nodes);
    const b = extent(tall.nodes);
    expect(a.w / a.h).toBeGreaterThan(b.w / b.h);
    const flat = await layoutFlat(model);
    // Parallel relations between the same two elements share one edge.
    expect(
      data(byId(flat.edges, "e:orders_api->e:inventory_api")).lines[0],
    ).toBe("2 relationships");
  });

  it("keeps the first candidate when every layout fits equally", () => {
    const n = (w: number, h: number): Node => ({
      id: "x",
      position: { x: 0, y: 0 },
      width: w,
      height: h,
      data: {},
    });
    const a = { nodes: [n(100, 100)], edges: [] };
    const b = { nodes: [n(100, 100)], edges: [] };
    expect(pickByAspect([a, b], 1)).toBe(a);
    expect(
      pickByAspect([a, { nodes: [n(50, 50)], edges: [] }], 1).nodes[0].width,
    ).toBe(50);
  });
});

describe("aact view layout — drilling into a boundary", () => {
  it("walks a boundary's ancestors innermost first", () => {
    const nested = {
      ...model,
      boundaries: {
        ...model.boundaries,
        orders: { ...model.boundaries.orders, boundaryNames: ["core"] },
        core: boundary("core", []),
      },
    } as Model;
    expect(ancestorsOf(nested, "core")).toEqual(["core", "orders"]);
    expect(ancestorsOf(nested, "orders_api")).toEqual(["orders"]);
    expect(ancestorsOf(nested, "customer")).toEqual([]);
  });

  it("shows the neighbours one relationship away, outside the frame", () => {
    const scope = drillScope(model, "orders");
    expect(scope.neighbourElements.map((e) => e.name)).toEqual(["customer"]);
    expect(scope.neighbourBoundaries.map((b) => b.name)).toEqual(["inventory"]);
    // payment has no relationship with Orders: not drawn.
    const pairs = scope.relations.map((r) => `${r.from}->${r.to}`).sort();
    expect(pairs).toEqual(
      [
        "customer->orders_api",
        "inventory->orders_db",
        "orders_api->inventory",
        "orders_api->orders_db",
      ].sort(),
    );
  });

  it("frames the scope and keeps its children collapsed", async () => {
    const result = await layoutDrill(model, "orders", 1.6);
    const frame = result.nodes.find((n) => n.id === "b:orders")!;
    expect(frame.data).toMatchObject({ expanded: true, canExpand: false });
    expect(result.nodes.find((n) => n.id === "e:orders_db")!.parentId).toBe(
      "b:orders",
    );
    const neighbour = result.nodes.find((n) => n.id === "b:inventory")!;
    expect(neighbour.parentId).toBeUndefined();
    expect(neighbour.data).toMatchObject({ expanded: false, canExpand: false });
    expect(result.nodes.some((n) => n.id === "e:payment")).toBe(false);
    // Without a scope (or with an unknown one) it is the landscape.
    const top = await layoutDrill(model, null);
    expect(top.nodes.map((n) => n.id).sort()).toEqual(
      ["b:inventory", "b:orders", "e:customer", "e:payment"].sort(),
    );
    expect((await layoutDrill(model, "missing")).nodes).toHaveLength(4);
  });
});

describe("aact view geometry", () => {
  it("rounds orthogonal bends and clamps the radius on short jogs", () => {
    expect(roundedPath([])).toBe("");
    expect(roundedPath([{ x: 0, y: 0 }])).toBe("M 0 0");
    expect(
      roundedPath([
        { x: 0, y: 0 },
        { x: 100, y: 0 },
        { x: 100, y: 6 },
        { x: 200, y: 6 },
      ]),
    ).toBe("M 0 0 L 97 0 Q 100 0 100 3 L 100 3 Q 100 6 103 6 L 200 6");
  });
});

describe("relationships written on a system with containers", () => {
  const nested: Model = {
    elements: {
      user: el("user", "Person", [{ to: "shop", tags: [] }]),
      api: el("api", "Container", [
        { to: "crm", tags: [] },
        { to: "db", tags: [] },
      ]),
      db: el("db", "ContainerDb"),
      crm_api: el("crm_api", "Container"),
    },
    boundaries: {
      shop: {
        name: "shop",
        label: "Shop",
        kind: "System",
        tags: [],
        elementNames: ["api", "db"],
        boundaryNames: [],
        relations: [{ to: "crm", tags: [] }],
      },
      crm: {
        name: "crm",
        label: "CRM",
        kind: "System",
        tags: [],
        elementNames: ["crm_api"],
        boundaryNames: [],
      },
    },
    rootBoundaryNames: ["shop", "crm"],
  };
  const pairs = (
    relations: readonly {
      from: string;
      to: string;
      relations: readonly unknown[];
    }[],
  ) => relations.map((r) => `${r.from}->${r.to} x${r.relations.length}`).sort();

  it("draws them between the systems, once", () => {
    const { relations } = sliceModel(nested, [{ kind: "landscape" }]);
    // shop -> crm is detailed by api -> crm.
    expect(pairs(relations)).toEqual(["shop->crm x1", "user->shop x1"]);
  });

  it("shows only what is known about the inside of a scope", () => {
    const { relations, neighbourBoundaries } = drillScope(nested, "shop");
    expect(pairs(relations)).toEqual(["api->crm x1", "api->db x1"]);
    expect(neighbourBoundaries.map((b) => b.name)).toEqual(["crm"]);
  });

  it("ends them at the frame of an expanded system", async () => {
    const { edges, nodes } = await layoutNested(
      nested,
      new Set(["shop", "crm"]),
    );
    expect(edges.map((e) => `${e.source}->${e.target}`).sort()).toEqual([
      "e:api->b:crm",
      "e:api->e:db",
      "e:user->b:shop",
    ]);
    for (const edge of edges) {
      expect((edge.data as EdgeData).points?.length).toBeGreaterThan(1);
    }
    expect(nodes).toHaveLength(6);
  });
});
