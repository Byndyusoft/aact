import type { DecorationState } from "../../packages/view/ui/src/decorate";
import {
  decorateEdges,
  decorateNodes,
  edgeTone,
  legendRows,
  neighbourhood,
  viewCounts,
  viewTitle,
} from "../../packages/view/ui/src/decorate";
import type { Model } from "../../packages/view/ui/src/types";

type Node = Parameters<typeof decorateNodes>[0][number];
type Edge = Parameters<typeof decorateEdges>[0][number];

const node = (
  id: string,
  data: Record<string, unknown> = {},
  type = "element",
): Node => ({
  id,
  type,
  position: { x: 0, y: 0 },
  data,
});
const edge = (
  source: string,
  target: string,
  data: Record<string, unknown> = {},
): Edge => ({
  id: `${source}->${target}`,
  source,
  target,
  data,
});

const base: DecorationState = {
  selectedNodeId: null,
  selectedEdgeId: null,
  hoveredNodeId: null,
  focus: false,
  edgeFilter: "all",
  cycleMembers: new Set(),
  elementDiff: new Map(),
  boundaryDiff: new Map(),
  relationDiff: new Map(),
};

// a → b → c, d isolated; b lives in boundary "sys".
const nodes = [
  node("e:a", { identity: "person", shape: "person" }),
  node("e:b", { identity: "container", shape: "box" }),
  node("e:c", { identity: "container", shape: "db" }),
  node("e:d", { identity: "external", shape: "box" }),
  node("b:sys", { expanded: true }, "boundary"),
];
const edges = [
  edge("e:a", "e:b", { crossBoundary: true }),
  edge("e:b", "e:c", { crossBoundary: false }),
];

const deco = (ns: Node[], id: string) => ns.find((n) => n.id === id)!.data;

describe("aact view decoration — focus and selection", () => {
  it("finds the 1-hop neighbourhood in both directions", () => {
    expect([...neighbourhood(edges, "e:b")].sort()).toEqual([
      "e:a",
      "e:b",
      "e:c",
    ]);
  });

  it("marks the selected node and dims nothing without focus", () => {
    const out = decorateNodes(nodes, edges, { ...base, selectedNodeId: "e:b" });
    expect(deco(out, "e:b").selected).toBe(true);
    expect(deco(out, "e:d").dim).toBeUndefined();
  });

  it("quietens everything outside the neighbourhood when focused, by colour", () => {
    const s = { ...base, selectedNodeId: "e:a", focus: true };
    const out = decorateNodes(nodes, edges, s);
    expect(deco(out, "e:b").dim).toBeUndefined();
    expect(deco(out, "e:c").dim).toBe(true);
    expect(deco(out, "e:d").dim).toBe(true);
    // An open boundary frames its children; it is never dimmed.
    expect(deco(out, "b:sys").dim).toBeUndefined();
    expect(edgeTone(edges[0], s)).toBe("strong");
    expect(edgeTone(edges[1], s)).toBe("faint");
  });

  it("strengthens edges touching the hovered or selected node", () => {
    expect(edgeTone(edges[1], { ...base, hoveredNodeId: "e:c" })).toBe(
      "strong",
    );
    expect(edgeTone(edges[1], base)).toBe("normal");
    expect(edgeTone(edges[1], { ...base, selectedEdgeId: "e:b->e:c" })).toBe(
      "accent",
    );
  });

  it("quietens intra-boundary edges under the cross-boundary filter", () => {
    const s = { ...base, edgeFilter: "cross-boundary" as const };
    expect(decorateEdges(edges, s).map((e) => e.data?.tone)).toEqual([
      "normal",
      "faint",
    ]);
  });
});

describe("aact view decoration — layers", () => {
  it("rings diff changes with a badge and colours changed relations", () => {
    const s: DecorationState = {
      ...base,
      elementDiff: new Map([
        ["a", "added"],
        ["b", "renamed"],
        ["c", "modified"],
        ["d", "moved"],
      ]),
      boundaryDiff: new Map([["sys", "modified"]]),
      relationDiff: new Map([
        ["a->b", "added"],
        ["b->c", "modified"],
      ]),
    };
    const out = decorateNodes(nodes, edges, s);
    expect(deco(out, "e:a")).toMatchObject({
      ring: "add",
      ringDashed: false,
      badge: { title: "Added" },
    });
    expect(deco(out, "e:b")).toMatchObject({
      ring: "mod",
      ringDashed: true,
      badge: { title: "Renamed" },
    });
    expect(deco(out, "e:c")).toMatchObject({
      ring: "mod",
      badge: { title: "Modified" },
    });
    expect(deco(out, "e:d")).toMatchObject({
      ring: "mod",
      badge: { title: "Moved" },
    });
    expect(deco(out, "b:sys")).toMatchObject({ ring: "mod" });
    expect(decorateEdges(edges, s).map((e) => e.data?.tone)).toEqual([
      "add",
      "mod",
    ]);
    expect(decorateNodes([node("x:odd")], [], s)[0].data.ring).toBeUndefined();
  });

  it("marks cycle members and the edges between them", () => {
    const s = { ...base, cycleMembers: new Set(["a", "b"]) };
    const out = decorateNodes(nodes, edges, s);
    expect(deco(out, "e:a")).toMatchObject({
      ring: "err",
      badge: { icon: "cycle" },
    });
    expect(deco(out, "e:c").ring).toBeUndefined();
    expect(edgeTone(edges[0], s)).toBe("err");
    expect(edgeTone(edge("b:sys", "e:a"), s)).toBe("normal");
  });
});

describe("aact view decoration — view card", () => {
  const model = {
    workspace: { name: "Shop" },
    elements: {},
    boundaries: {
      orders: { name: "orders", label: "Orders", kind: "System" },
      api: { name: "api", label: "API", kind: "Container" },
    },
  } as unknown as Model;

  it("titles the view after the C4 level it shows", () => {
    expect(viewTitle("drill", [{ kind: "landscape" }], model)).toBe(
      "System landscape view",
    );
    expect(viewTitle("drill", [], null)).toBe("System landscape view");
    expect(
      viewTitle(
        "drill",
        [
          { kind: "landscape" },
          { kind: "boundary", name: "orders", label: "Orders" },
        ],
        model,
      ),
    ).toBe("Container view: Orders");
    expect(viewTitle("drill", [{ kind: "boundary", name: "api" }], model)).toBe(
      "Component view: API",
    );
    expect(
      viewTitle("drill", [{ kind: "boundary", name: "gone" }], model),
    ).toBe("View: gone");
    expect(viewTitle("expand", [], model)).toBe("Expand view: Shop");
    expect(viewTitle("flat", [], model)).toBe("Flat view: Shop");
    expect(viewTitle("expand", [], null)).toBe("Expand view");
    expect(viewTitle("flat", [], null)).toBe("Flat view");
  });

  it("counts what is on the canvas, keeping number and noun together", () => {
    expect(viewCounts(nodes, edges)).toBe(
      "4 elements, 1 boundary, 2 relationships",
    );
    expect(viewCounts([node("e:a")], [])).toBe("1 element, 0 relationships");
  });

  it("lists only the notation present, in C4 order, plus overlay keys", () => {
    const decorated = decorateNodes(
      [
        ...nodes,
        node("b:inv", { expanded: false }, "boundary"),
        node("e:q", { identity: "system", shape: "queue" }),
      ],
      edges,
      {
        ...base,
        elementDiff: new Map([["a", "added"]]),
        cycleMembers: new Set(["b", "c"]),
      },
    );
    const toned = decorateEdges(edges, {
      ...base,
      cycleMembers: new Set(["b", "c"]),
      relationDiff: new Map([["a->b", "added"]]),
    });
    expect(legendRows(decorated, toned).map((r) => r.key)).toEqual([
      "person",
      "system",
      "container",
      "db",
      "queue",
      "external",
      "boundary",
      "rel",
      "ring-add",
      "rel-add",
      "ring-err",
      "rel-err",
    ]);
    expect(legendRows([], [])).toEqual([]);
  });
});
