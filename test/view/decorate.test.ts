import type { DecorationState } from "../../packages/view/ui/src/decorate";
import {
  decorateEdges,
  decorateNodes,
  edgeTone,
  issueCountsByNode,
  legendRows,
  neighbourhood,
  viewCounts,
  viewTitle,
} from "../../packages/view/ui/src/decorate";
import type { ChangeAction, Model } from "../../packages/view/ui/src/types";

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
  issueCounts: new Map(),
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
    // A cycle is a badge and red edges; the ring belongs to issues.
    expect(deco(out, "e:a")).toMatchObject({ badge: { icon: "cycle" } });
    expect(deco(out, "e:a").ring).toBeUndefined();
    expect(deco(out, "e:c").badge).toBeUndefined();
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
        issueCounts: new Map([
          ["e:b", { errors: 1, warnings: 0 }],
          ["e:d", { errors: 0, warnings: 2 }],
        ]),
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
      "ring-warn",
      "rel-err",
    ]);
    expect(legendRows([], [])).toEqual([]);
  });
});

describe("aact view decoration — issues and removed items", () => {
  const model = {
    elements: {},
    boundaries: {
      shop: {
        name: "shop",
        elementNames: ["api"],
        boundaryNames: ["core"],
      },
      core: { name: "core", elementNames: ["db"], boundaryNames: [] },
    },
  } as unknown as Model;

  it("pins each issue to the deepest node on the canvas that holds it", () => {
    const collapsed = [node("b:shop", {}, "boundary"), node("e:lone")];
    const counts = issueCountsByNode(collapsed, model, [
      { kind: "element", name: "db", severity: "error" },
      { kind: "element", name: "api", severity: "warning" },
      { kind: "boundary", name: "core", severity: "error" },
      { kind: "element", name: "lone", severity: "warning" },
      { kind: "element", name: "elsewhere", severity: "error" },
    ]);
    expect(Object.fromEntries(counts)).toEqual({
      "b:shop": { errors: 2, warnings: 1 },
      "e:lone": { errors: 0, warnings: 1 },
    });
    const open = [
      node("b:shop", { expanded: true }, "boundary"),
      node("e:api"),
      node("b:core", {}, "boundary"),
    ];
    expect(
      Object.fromEntries(
        issueCountsByNode(open, model, [
          { kind: "element", name: "db", severity: "error" },
          { kind: "element", name: "api", severity: "error" },
        ]),
      ),
    ).toEqual({
      "b:core": { errors: 1, warnings: 0 },
      "e:api": { errors: 1, warnings: 0 },
    });
  });

  it("rings errors solid and warnings dashed, with a count badge", () => {
    const s = {
      ...base,
      cycleMembers: new Set(["a"]),
      issueCounts: new Map([
        ["e:a", { errors: 2, warnings: 1 }],
        ["e:b", { errors: 0, warnings: 1 }],
      ]),
    };
    const out = decorateNodes(nodes, edges, s);
    expect(deco(out, "e:a")).toMatchObject({
      ring: "err",
      ringDashed: false,
      badge: { tone: "err", text: "3", title: "2 errors, 1 warning" },
    });
    expect(deco(out, "e:b")).toMatchObject({
      ring: "warn",
      ringDashed: true,
      badge: { tone: "warn", text: "1", title: "1 warning" },
    });
    // A diff ring wins over issues.
    const withDiff = decorateNodes(nodes, edges, {
      ...s,
      elementDiff: new Map<string, ChangeAction>([["a", "added"]]),
    });
    expect(deco(withDiff, "e:a").ring).toBe("add");
  });

  it("ghosts removed items without a hue", () => {
    const s = {
      ...base,
      elementDiff: new Map<string, ChangeAction>([["c", "removed"]]),
      relationDiff: new Map<string, ChangeAction>([["b->c", "removed"]]),
    };
    const out = decorateNodes(nodes, edges, s);
    expect(deco(out, "e:c")).toMatchObject({
      removed: true,
      ring: null,
      badge: { tone: "neutral", icon: "minus" },
    });
    const toned = decorateEdges(edges, s);
    expect(toned[1].data?.tone).toBe("removed");
    expect(legendRows(out, toned).map((r) => r.key)).toEqual(
      expect.arrayContaining(["removed", "rel-removed"]),
    );
  });
});
