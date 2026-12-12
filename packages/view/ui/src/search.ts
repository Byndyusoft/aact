import { boundaryTypeLine, elementTypeLine } from "./layout";
import type { Model } from "./types.ts";

export interface SearchHit {
  readonly kind: "element" | "boundary";
  readonly name: string;
  readonly label: string;
  readonly typeLine: string;
  /** Enclosing boundaries, outermost first, for telling namesakes apart. */
  readonly path: string;
}

const MAX_HITS = 12;

/**
 * Elements and boundaries whose label or id contains every word of the
 * query (case-insensitive). Label prefix matches rank first, then
 * other label matches, then id-only matches; ties keep model order.
 */
export const searchModel = (model: Model, query: string): SearchHit[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];

  const parent = new Map<string, string>();
  for (const b of Object.values(model.boundaries)) {
    for (const c of b.boundaryNames) parent.set(c, b.name);
    for (const e of b.elementNames) parent.set(e, b.name);
  }
  const pathOf = (name: string): string => {
    const labels: string[] = [];
    for (let p = parent.get(name); p !== undefined; p = parent.get(p)) {
      labels.unshift(model.boundaries[p]?.label ?? p);
    }
    return labels.join(" / ");
  };

  const scored: { hit: SearchHit; score: number; order: number }[] = [];
  const consider = (hit: Omit<SearchHit, "path">, order: number): void => {
    const label = hit.label.toLowerCase();
    const id = hit.name.toLowerCase();
    if (!words.every((w) => label.includes(w) || id.includes(w))) return;
    const score = label.startsWith(words[0]!)
      ? 0
      : words.every((w) => label.includes(w))
        ? 1
        : 2;
    scored.push({ hit: { ...hit, path: pathOf(hit.name) }, score, order });
  };
  let order = 0;
  for (const e of Object.values(model.elements)) {
    consider(
      {
        kind: "element",
        name: e.name,
        label: e.label,
        typeLine: elementTypeLine(e),
      },
      order++,
    );
  }
  for (const b of Object.values(model.boundaries)) {
    consider(
      {
        kind: "boundary",
        name: b.name,
        label: b.label,
        typeLine: boundaryTypeLine(b.kind),
      },
      order++,
    );
  }
  return scored
    .sort((a, b) => a.score - b.score || a.order - b.order)
    .slice(0, MAX_HITS)
    .map((s) => s.hit);
};
