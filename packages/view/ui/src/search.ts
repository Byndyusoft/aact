import { boundaryTypeLine, elementTypeLine } from "./layout";
import type { Model } from "./types.ts";

/** Result groups, in the order they are listed. */
export const SEARCH_GROUPS = [
  "People",
  "Software systems",
  "Containers",
  "Components",
  "Boundaries",
  "Relationships",
] as const;

export type SearchGroup = (typeof SEARCH_GROUPS)[number];

interface HitBase {
  readonly group: SearchGroup;
  /** What the row shows in bold. */
  readonly label: string;
  /** `[start, end)` of the first query word inside `label`, if there. */
  readonly match: readonly [number, number] | null;
  readonly typeLine: string;
  /** Where it sits: the enclosing boundary, or a relationship's ends. */
  readonly within: string;
}

export interface NodeHit extends HitBase {
  readonly kind: "element" | "boundary";
  readonly name: string;
}

export interface RelationHit extends HitBase {
  readonly kind: "relation";
  readonly from: string;
  readonly to: string;
}

export type SearchHit = NodeHit | RelationHit;

type Candidate = Omit<NodeHit, "match"> | Omit<RelationHit, "match">;

const MAX_PER_GROUP = 6;

const groupOfKind = (kind: string): SearchGroup => {
  if (kind === "Person") return "People";
  if (kind === "System") return "Software systems";
  if (kind.startsWith("Container")) return "Containers";
  if (kind.startsWith("Component")) return "Components";
  return "Boundaries";
};

/**
 * Elements, boundaries and relationships whose text contains every word
 * of the query (case-insensitive). Elements and boundaries match on
 * label or id; relationships on their description, technology or the
 * labels of both ends. Results come grouped by C4 type; within a group,
 * label-prefix matches rank first, then other label matches, then the
 * rest, and ties keep model order.
 */
export const searchModel = (model: Model, query: string): SearchHit[] => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const first = words[0]!;

  const parent = new Map<string, string>();
  for (const b of Object.values(model.boundaries)) {
    for (const c of b.boundaryNames) parent.set(c, b.name);
    for (const e of b.elementNames) parent.set(e, b.name);
  }
  const withinOf = (name: string): string => {
    const p = parent.get(name);
    return p === undefined ? "" : (model.boundaries[p]?.label ?? p);
  };
  const labelOf = (name: string): string => model.elements[name]?.label ?? name;

  const scored: { hit: SearchHit; score: number; order: number }[] = [];
  let order = 0;
  const consider = (hit: Candidate, haystack: string): void => {
    order++;
    if (!words.every((w) => haystack.includes(w))) return;
    const label = hit.label.toLowerCase();
    const at = label.indexOf(first);
    const score = at === 0 ? 0 : words.every((w) => label.includes(w)) ? 1 : 2;
    const match: [number, number] | null =
      at < 0 ? null : [at, at + first.length];
    scored.push({ hit: { ...hit, match } as SearchHit, score, order });
  };

  for (const e of Object.values(model.elements)) {
    consider(
      {
        kind: "element",
        name: e.name,
        group: groupOfKind(e.kind),
        label: e.label,
        typeLine: elementTypeLine(e),
        within: withinOf(e.name),
      },
      `${e.label}\n${e.name}`.toLowerCase(),
    );
  }
  for (const b of Object.values(model.boundaries)) {
    consider(
      {
        kind: "boundary",
        name: b.name,
        group: groupOfKind(b.kind),
        label: b.label,
        typeLine: boundaryTypeLine(b.kind),
        within: withinOf(b.name),
      },
      `${b.label}\n${b.name}`.toLowerCase(),
    );
  }
  for (const e of Object.values(model.elements)) {
    for (const r of e.relations) {
      const ends = `${labelOf(e.name)} → ${labelOf(r.to)}`;
      consider(
        {
          kind: "relation",
          from: e.name,
          to: r.to,
          group: "Relationships",
          label: r.description || ends,
          typeLine: r.technology ?? "",
          within: r.description ? ends : "",
        },
        `${r.description ?? ""}\n${r.technology ?? ""}\n${ends}`.toLowerCase(),
      );
    }
  }

  const byGroup = new Map<SearchGroup, typeof scored>();
  for (const s of scored) {
    const list = byGroup.get(s.hit.group);
    if (list) list.push(s);
    else byGroup.set(s.hit.group, [s]);
  }
  return SEARCH_GROUPS.flatMap((g) =>
    (byGroup.get(g) ?? [])
      .sort((a, b) => a.score - b.score || a.order - b.order)
      .slice(0, MAX_PER_GROUP)
      .map((s) => s.hit),
  );
};
