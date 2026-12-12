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
