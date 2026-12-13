import type { Point } from "./layout.ts";

const sign = (n: number): number => (n > 0 ? 1 : n < 0 ? -1 : 0);

/**
 * SVG path through an orthogonal polyline with each bend rounded by
 * a quadratic curve of radius `r` (clamped to half of the shorter
 * adjacent segment so short jogs don't overshoot).
 */
export const roundedPath = (points: readonly Point[], r = 8): string => {
  const first = points[0];
  if (!first) return "";
  let d = `M ${first.x} ${first.y}`;
  for (let i = 1; i < points.length - 1; i++) {
    const a = points[i - 1]!;
    const b = points[i]!;
    const c = points[i + 1]!;
    const l1 = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    const l2 = Math.abs(c.x - b.x) + Math.abs(c.y - b.y);
    const rr = Math.min(r, l1 / 2, l2 / 2);
    const sx = b.x - rr * sign(b.x - a.x);
    const sy = b.y - rr * sign(b.y - a.y);
    const ex = b.x + rr * sign(c.x - b.x);
    const ey = b.y + rr * sign(c.y - b.y);
    d += ` L ${sx} ${sy} Q ${b.x} ${b.y} ${ex} ${ey}`;
  }
  const last = points[points.length - 1]!;
  if (points.length > 1) d += ` L ${last.x} ${last.y}`;
  return d;
};

/** Vertical radius of a cylinder's ends / horizontal radius of a pipe's. */
export const RY = 12;

/** C4 Person proportions for a node of `w`×`h`: head diameter, where
 *  the body starts, and the body's top / bottom corner radii. */
export const personGeometry = (
  w: number,
  h: number,
): { hd: number; bodyTop: number; rt: number; rb: number } => {
  const hd = Math.min(48, Math.round(h * 0.36));
  const bodyTop = hd - Math.round((hd * 14) / 48);
  const rt = Math.round(Math.min(0.4 * (h - bodyTop), w / 2 - hd / 2 - 8));
  return { hd, bodyTop, rt, rb: 12 };
};

/** Rounded "shoulders" rectangle: large top radius, small bottom one. */
export const shouldersPath = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  rt: number,
  rb: number,
): string =>
  `M${x0 + rt} ${y0} H${x1 - rt} A${rt} ${rt} 0 0 1 ${x1} ${y0 + rt} ` +
  `V${y1 - rb} A${rb} ${rb} 0 0 1 ${x1 - rb} ${y1} H${x0 + rb} ` +
  `A${rb} ${rb} 0 0 1 ${x0} ${y1 - rb} V${y0 + rt} A${rt} ${rt} 0 0 1 ${x0 + rt} ${y0} Z`;

/** Database cylinder outline, grown by `o` and inset by `s` (half a stroke). */
export const cylinderPath = (
  w: number,
  h: number,
  o: number,
  s: number,
): string =>
  `M${-o + s} ${RY} A${w / 2 + o - s} ${RY + o - s} 0 0 1 ${w + o - s} ${RY} ` +
  `V${h - RY} A${w / 2 + o - s} ${RY + o - s} 0 0 1 ${-o + s} ${h - RY} Z`;

/** Queue pipe outline, grown by `o` and inset by `s`. */
export const pipePath = (w: number, h: number, o: number, s: number): string =>
  `M${RY} ${-o + s} H${w - RY} A${RY + o - s} ${h / 2 + o - s} 0 0 1 ${w - RY} ${h + o - s} ` +
  `H${RY} A${RY + o - s} ${h / 2 + o - s} 0 0 1 ${RY} ${-o + s} Z`;
