import type { ExportPalette } from "../../packages/view/ui/src/exportSvg";
import { exportSvg, wrap } from "../../packages/view/ui/src/exportSvg";

const c = (stroke: string) => ({ stroke, ink: stroke, fill: "#ffffff" });
const palette: ExportPalette = {
  canvas: "#f5f7f9",
  text2: "#444444",
  muted: "#888888",
  boundary: "#015093",
  identity: {
    person: c("#00386b"),
    system: c("#015398"),
    container: c("#2a71b4"),
    component: c("#5592c9"),
    external: c("#717881"),
  },
  edge: {
    faint: "#e0e0e0",
    normal: "#999999",
    strong: "#444444",
    accent: "#0066ff",
    err: "#cc0000",
    add: "#008800",
    mod: "#7700cc",
    removed: "#999999",
  },
  edgeText: {
    faint: "#888888",
    normal: "#888888",
    strong: "#444444",
    accent: "#0066ff",
    err: "#cc0000",
    add: "#008800",
    mod: "#7700cc",
    removed: "#888888",
  },
  ring: {
    err: "#cc0000",
    warn: "#aa7700",
    add: "#008800",
    mod: "#7700cc",
    accent: "#0066ff",
  },
};

describe("aact view export — SVG", () => {
  it("wraps words into a fixed number of lines and clips the rest", () => {
    expect(wrap("one two three", 100, 10, 2)).toEqual(["one two", "three"]);
    expect(wrap("aaa bbb ccc ddd eee", 70, 10, 2)).toEqual([
      "aaa bbb",
      "ccc dd…",
    ]);
    expect(wrap("", 100, 10, 2)).toEqual([]);
  });

  it("draws frames, shapes and routed edges at absolute positions", () => {
    const { svg, width, height } = exportSvg(
      [
        {
          id: "b:shop",
          type: "boundary",
          position: { x: 100, y: 50 },
          width: 400,
          height: 300,
          data: { label: "Shop", typeLine: "Software System", expanded: true },
        },
        {
          id: "e:db",
          type: "element",
          parentId: "b:shop",
          position: { x: 20, y: 60 },
          width: 224,
          height: 112,
          data: {
            label: "Orders <DB>",
            typeLine: "Container: PostgreSQL",
            description: "Order storage",
            identity: "container",
            shape: "db",
            ring: "err",
          },
        },
        {
          id: "e:p",
          type: "element",
          position: { x: 0, y: 0 },
          width: 224,
          height: 136,
          data: {
            label: "Customer",
            identity: "person",
            shape: "person",
            removed: true,
          },
        },
        {
          id: "b:pay",
          type: "boundary",
          position: { x: 600, y: 0 },
          width: 224,
          height: 112,
          data: {
            label: "Payments",
            kind: "Container",
            childLabel: "2 components",
            typeLine: "Container",
          },
        },
        {
          id: "e:q",
          type: "element",
          position: { x: 600, y: 300 },
          width: 224,
          height: 112,
          data: {
            label: "Bus",
            identity: "system",
            shape: "queue",
            selected: true,
          },
        },
      ],
      [
        {
          id: "e:p->e:db",
          data: {
            tone: "add",
            lines: ["Reads", "[SQL]"],
            points: [
              { x: 112, y: 136 },
              { x: 112, y: 200 },
              { x: 120, y: 200 },
            ],
            labelBox: { x: 60, y: 150, width: 80, height: 34 },
          },
        },
        {
          id: "e:q->e:p",
          data: {
            tone: "faint",
            lines: ["hidden"],
            points: [
              { x: 0, y: 0 },
              { x: 10, y: 0 },
            ],
          },
        },
        { id: "no-route", data: { points: null } },
      ],
      palette,
      "Container view: Shop",
    );
    expect(width).toBe(824 + 64);
    expect(height).toBe(412 + 64);
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(
      true,
    );
    expect(svg).toContain("<title>Container view: Shop</title>");
    // Escaped text, absolute child position, dashed frame.
    expect(svg).toContain("Orders &lt;DB&gt;");
    expect(svg).toContain("translate(120 110)");
    expect(svg).toContain('stroke-dasharray="10 6"');
    // Ring colour, removed ghost, collapsed boundary as a container box.
    expect(svg).toContain('stroke="#cc0000"');
    expect(svg).toContain('opacity="0.45"');
    expect(svg).toContain("2 components");
    expect(svg).toContain('stroke="#2a71b4"');
    // Edge colour and label; faint edges lose their label.
    expect(svg).toContain('stroke="#008800"');
    expect(svg).toContain(">[SQL]<");
    expect(svg).not.toContain("hidden");
  });

  it("draws status badges as pills with a count or a glyph", () => {
    const at = (id: string, data: Record<string, unknown>) => ({
      id,
      type: "element",
      position: { x: 0, y: 0 },
      width: 224,
      height: 136,
      data: { label: id, identity: "container", shape: "box", ...data },
    });
    const { svg } = exportSvg(
      [
        at("e:a", {
          badge: { tone: "err", text: "12", title: "12 errors" },
        }),
        at("e:b", {
          shape: "person",
          badge: { tone: "neutral", icon: "minus", title: "Removed" },
        }),
        at("e:c", { badge: { tone: "add", icon: "logo", title: "Odd" } }),
      ],
      [],
      palette,
    );
    expect(svg).toContain("<title>12 errors</title>");
    expect(svg).toContain(">12</text>");
    expect(svg).toContain(">\u2212</text>");
    expect(svg).toContain('fill="#cc0000"');
    // Unknown icon: an empty pill rather than a broken glyph.
    expect(svg).toContain("<title>Odd</title>");
  });

  it("exports an empty canvas as a padded blank image", () => {
    const { width, height, svg } = exportSvg([], [], palette);
    expect([width, height]).toEqual([64, 64]);
    expect(svg).not.toContain("<title>");
  });
});
