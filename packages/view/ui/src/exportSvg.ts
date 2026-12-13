import type { EdgeTone, NodeDecoration } from "./decorate.ts";
import {
  RY,
  cylinderPath,
  personGeometry,
  pipePath,
  roundedPath,
  shouldersPath,
} from "./geometry";
import type { EdgeData, Identity, Point, Shape } from "./layout.ts";

/**
 * Canvas → standalone SVG, built from the laid-out nodes and edges
 * rather than by screenshotting the DOM: the file is vector, keeps
 * real text, and needs no rendering library. It draws what is on the
 * canvas — same shapes, colours, rings and tones as the current view.
 */

export interface ShapeColours {
  readonly stroke: string;
  readonly ink: string;
  readonly fill: string;
}

/** Resolved colours (plain CSS colours, no `var()`). */
export interface ExportPalette {
  readonly canvas: string;
  readonly text2: string;
  readonly muted: string;
  readonly boundary: string;
  readonly identity: Readonly<Record<Identity, ShapeColours>>;
  readonly edge: Readonly<Record<EdgeTone, string>>;
  readonly edgeText: Readonly<Record<EdgeTone, string>>;
  readonly ring: Readonly<
    Record<"err" | "warn" | "add" | "mod" | "accent", string>
  >;
}

export interface ExportNode {
  readonly id: string;
  readonly type?: string;
  readonly position: Point;
  readonly width?: number;
  readonly height?: number;
  readonly parentId?: string;
  readonly data: Record<string, unknown>;
}

export interface ExportEdge {
  readonly id: string;
  readonly data?: Record<string, unknown>;
}

/** A collapsed boundary reads as the element it stands for. */
const BOUNDARY_IDENTITY: Readonly<Record<string, Identity>> = {
  Enterprise: "system",
  System: "system",
  Container: "container",
  Component: "component",
};

const FONT =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";
const PAD = 32;

const esc = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Fit text into `max` px at roughly `charW` px per character. */
const clip = (text: string, max: number, charW: number): string => {
  const n = Math.floor(max / charW);
  return text.length <= n ? text : `${text.slice(0, Math.max(n - 1, 1))}…`;
};

/** Greedy word wrap into at most `lines` lines; the last one is clipped. */
export const wrap = (
  text: string,
  max: number,
  charW: number,
  lines: number,
): string[] => {
  const n = Math.max(Math.floor(max / charW), 1);
  const out: string[] = [];
  let line = "";
  const words = text.split(/\s+/).filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    const next = line ? `${line} ${word}` : word;
    if (next.length <= n || !line) {
      line = next;
      continue;
    }
    if (out.length === lines - 1) {
      out.push(clip(`${line} ${words.slice(i).join(" ")}`, max, charW));
      return out;
    }
    out.push(line);
    line = word;
  }
  if (line) out.push(clip(line, max, charW));
  return out;
};

const absolute = (nodes: readonly ExportNode[]): Map<string, Point> => {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<string, Point>();
  const resolve = (n: ExportNode): Point => {
    const known = out.get(n.id);
    if (known) return known;
    const parent = n.parentId ? byId.get(n.parentId) : undefined;
    const base = parent ? resolve(parent) : { x: 0, y: 0 };
    const p = { x: base.x + n.position.x, y: base.y + n.position.y };
    out.set(n.id, p);
    return p;
  };
  for (const n of nodes) resolve(n);
  return out;
};

interface NodeView extends NodeDecoration {
  label?: string;
  typeLine?: string;
  description?: string;
  identity?: Identity;
  shape?: Shape;
  expanded?: boolean;
  childLabel?: string;
  kind?: string;
}

const text = (x: number, y: number, content: string, attrs: string): string =>
  `<text x="${x}" y="${y}" ${attrs}>${esc(content)}</text>`;

const ringStroke = (d: NodeView, palette: ExportPalette): string | null => {
  const ring = d.ring ?? (d.selected ? "accent" : null);
  return ring ? palette.ring[ring] : null;
};

const renderBoundaryFrame = (
  d: NodeView,
  w: number,
  h: number,
  palette: ExportPalette,
): string => {
  const stroke = ringStroke(d, palette) ?? palette.boundary;
  const name = esc(d.label ?? "");
  const type = d.typeLine
    ? ` <tspan font-size="11" font-weight="400" fill="${palette.text2}">[${esc(d.typeLine)}]</tspan>`
    : "";
  return (
    `<rect x="0.75" y="0.75" width="${w - 1.5}" height="${h - 1.5}" rx="12" fill="none" stroke="${stroke}" stroke-width="1.5" stroke-dasharray="10 6"/>` +
    `<text x="12" y="24" font-size="13" font-weight="600" fill="${palette.text2}">${name}${type}</text>`
  );
};

const renderShape = (
  d: NodeView,
  w: number,
  h: number,
  palette: ExportPalette,
): string => {
  const c = palette.identity[d.identity ?? "system"];
  const ring = ringStroke(d, palette);
  const sw = ring ? 1.5 : 2;
  const s = sw / 2;
  const paint = `fill="${c.fill}" stroke="${c.stroke}" stroke-width="${sw}"`;
  const ringPaint = ring
    ? `fill="none" stroke="${ring}" stroke-width="2"${d.ringDashed ? ' stroke-dasharray="4 3"' : ""}`
    : "";
  const shape = d.shape ?? "box";
  let body = "";
  let top = 8;
  let padX = 12;
  if (shape === "person") {
    const p = personGeometry(w, h);
    body =
      (ring
        ? `<rect x="-4" y="${p.bodyTop - 4}" width="${w + 8}" height="${h - p.bodyTop + 8}" rx="${p.rt + 4}" ${ringPaint}/>`
        : "") +
      `<path d="${shouldersPath(s, p.bodyTop + s, w - s, h - s, Math.max(p.rt - s, 0), p.rb - s)}" ${paint}/>` +
      `<circle cx="${w / 2}" cy="${p.hd / 2}" r="${p.hd / 2 - s}" ${paint}/>`;
    top = p.hd + 2;
  } else if (shape === "db") {
    body =
      (ring ? `<path d="${cylinderPath(w, h, 4, 0)}" ${ringPaint}/>` : "") +
      `<path d="${cylinderPath(w, h, 0, s)}" ${paint}/>` +
      `<path d="M${s} ${RY} A${w / 2 - s} ${RY - s} 0 0 0 ${w - s} ${RY}" fill="none" stroke="${c.stroke}" stroke-width="${sw}"/>`;
    top = 28;
  } else if (shape === "queue") {
    body =
      (ring ? `<path d="${pipePath(w, h, 4, 0)}" ${ringPaint}/>` : "") +
      `<path d="${pipePath(w, h, 0, s)}" ${paint}/>` +
      `<path d="M${w - RY} ${s} A${RY - s} ${h / 2 - s} 0 0 0 ${w - RY} ${h - s}" fill="none" stroke="${c.stroke}" stroke-width="${sw}"/>`;
    padX = 28;
  } else {
    body =
      (ring
        ? `<rect x="-3.5" y="-3.5" width="${w + 7}" height="${h + 7}" rx="11" ${ringPaint}/>`
        : "") +
      `<rect x="${s}" y="${s}" width="${w - sw}" height="${h - sw}" rx="8" ${paint}/>`;
  }

  // Text block, vertically centred in the area below `top`.
  const max = w - padX * 2;
  const desc = d.description ? wrap(d.description, max, 6.2, 2) : [];
  const sub = d.childLabel ? [d.childLabel] : [];
  const blockH =
    20 + 16 + (desc.length ? 4 + desc.length * 16 : 0) + sub.length * 16;
  let y = top + Math.max((h - top - 8 - blockH) / 2, 0);
  const cx = w / 2;
  const lines: string[] = [];
  y += 15;
  lines.push(
    text(
      cx,
      y,
      clip(d.label ?? "", max, 8.6),
      `font-size="15" font-weight="600" fill="${c.ink}"`,
    ),
  );
  y += 16;
  if (d.typeLine)
    lines.push(
      text(
        cx,
        y,
        clip(`[${d.typeLine}]`, max, 6),
        `font-size="11" fill="${c.ink}"`,
      ),
    );
  for (const s2 of sub) {
    y += 16;
    lines.push(text(cx, y, s2, `font-size="11" fill="${c.ink}"`));
  }
  if (desc.length) y += 4;
  for (const line of desc) {
    y += 16;
    lines.push(text(cx, y, line, `font-size="12" fill="${palette.text2}"`));
  }
  const strike = d.removed ? ' text-decoration="line-through"' : "";
  const badgeTop = shape === "person" ? personGeometry(w, h).bodyTop : 0;
  return (
    `${body}<g text-anchor="middle"${strike}>${lines.join("")}</g>` +
    renderBadge(d, w, badgeTop, palette)
  );
};

/** Text stand-ins for the badge icons, so the file needs no icon font. */
const BADGE_GLYPH: Readonly<Partial<Record<string, string>>> = {
  plus: "+",
  minus: "\u2212",
  tilde: "~",
  cycle: "\u21bb",
  err: "!",
};

/** The status pill on a node's top-right corner, as on the canvas. */
const renderBadge = (
  d: NodeView,
  w: number,
  top: number,
  palette: ExportPalette,
): string => {
  const b = d.badge;
  if (!b) return "";
  const content = b.text ?? (b.icon ? (BADGE_GLYPH[b.icon] ?? "") : "");
  const bw = Math.max(20, content.length * 7 + 10);
  const x = w + 10 - bw;
  const y = top - 10;
  const fill = b.tone === "neutral" ? palette.muted : palette.ring[b.tone];
  return (
    `<g><title>${esc(b.title)}</title>` +
    `<rect x="${x}" y="${y}" width="${bw}" height="20" rx="10" fill="${fill}"/>` +
    text(
      x + bw / 2,
      y + 14,
      content,
      `text-anchor="middle" font-size="11" font-weight="600" fill="${palette.canvas}"`,
    ) +
    `</g>`
  );
};

const renderEdge = (e: ExportEdge, palette: ExportPalette): string => {
  const d = (e.data ?? {}) as Partial<EdgeData> & { tone?: EdgeTone };
  const points = d.points;
  if (!points || points.length < 2) return "";
  const tone = d.tone ?? "normal";
  const colour = palette.edge[tone];
  const opacity = tone === "removed" ? ' opacity="0.45"' : "";
  const width = tone === "faint" ? 1 : 1.5;
  const end = points[points.length - 1]!;
  const prev = points[points.length - 2]!;
  // Arrowhead along the last segment.
  const angle = (Math.atan2(end.y - prev.y, end.x - prev.x) * 180) / Math.PI;
  let out =
    `<g${opacity}><path d="${roundedPath(points, 8)}" fill="none" stroke="${colour}" stroke-width="${width}" stroke-dasharray="5 4"/>` +
    `<path d="M-9 -4 L0 0 L-9 4 Z" fill="${colour}" transform="translate(${end.x} ${end.y}) rotate(${angle})"/>`;
  const lines = tone === "faint" ? [] : (d.lines ?? []);
  const box = d.labelBox;
  if (lines.length && box) {
    const cx = box.x + box.width / 2;
    const top = box.y + box.height / 2 - (lines.length * 16) / 2;
    out += `<rect x="${box.x}" y="${top - 1}" width="${box.width}" height="${lines.length * 16 + 2}" rx="4" fill="${palette.canvas}"/>`;
    out += `<g text-anchor="middle" fill="${palette.edgeText[tone]}"${tone === "removed" ? ' text-decoration="line-through"' : ""}>`;
    lines.forEach((line, i) => {
      out += text(
        cx,
        top + 12 + i * 16,
        clip(line, box.width, i === 0 ? 7 : 6.4),
        `font-size="${i === 0 ? 12 : 11}"`,
      );
    });
    out += "</g>";
  }
  return `${out}</g>`;
};

/** A complete SVG document for the given canvas. */
export const exportSvg = (
  nodes: readonly ExportNode[],
  edges: readonly ExportEdge[],
  palette: ExportPalette,
  title?: string,
): { svg: string; width: number; height: number } => {
  const pos = absolute(nodes);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const n of nodes) {
    const p = pos.get(n.id)!;
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x + (n.width ?? 0));
    maxY = Math.max(maxY, p.y + (n.height ?? 0));
  }
  for (const e of edges) {
    for (const p of ((e.data ?? {}) as Partial<EdgeData>).points ?? []) {
      minX = Math.min(minX, p.x);
      minY = Math.min(minY, p.y);
      maxX = Math.max(maxX, p.x);
      maxY = Math.max(maxY, p.y);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = minY = 0;
    maxX = maxY = 0;
  }
  const width = Math.ceil(maxX - minX + PAD * 2);
  const height = Math.ceil(maxY - minY + PAD * 2);

  // Frames first so elements and edges draw over them.
  const ordered = [...nodes].sort(
    (a, b) =>
      Number(Boolean((b.data as NodeView).expanded)) -
      Number(Boolean((a.data as NodeView).expanded)),
  );
  const parts: string[] = [];
  for (const n of ordered) {
    const p = pos.get(n.id)!;
    const d = n.data as NodeView;
    const w = n.width ?? 0;
    const h = n.height ?? 0;
    const body =
      n.type !== "boundary"
        ? renderShape({ ...d, childLabel: undefined }, w, h, palette)
        : d.expanded
          ? renderBoundaryFrame(d, w, h, palette)
          : renderShape(
              {
                ...d,
                identity: BOUNDARY_IDENTITY[String(d.kind)] ?? "system",
                shape: "box",
                description: undefined,
              },
              w,
              h,
              palette,
            );
    const opacity = d.removed ? ' opacity="0.45"' : "";
    parts.push(`<g transform="translate(${p.x} ${p.y})"${opacity}>${body}</g>`);
  }
  const frames = parts.filter(
    (_, i) => (ordered[i]!.data as NodeView).expanded,
  );
  const rest = parts.filter((_, i) => !(ordered[i]!.data as NodeView).expanded);
  const edgeParts = edges.map((e) => renderEdge(e, palette));

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">` +
    (title ? `<title>${esc(title)}</title>` : "") +
    `<rect width="100%" height="100%" fill="${palette.canvas}"/>` +
    `<g transform="translate(${PAD - minX} ${PAD - minY})">` +
    frames.join("") +
    edgeParts.join("") +
    rest.join("") +
    `</g></svg>`;
  return { svg, width, height };
};
