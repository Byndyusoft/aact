import { allRelations, boundaryEnd, nestingOf } from "./nesting";
import type { Boundary, Element, ElementKind, Model, Relation } from "./types";

/**
 * Issue найденный validateModel — проблема в loader output'е, которую
 * раньше silent drop'ало (Structurizr component relations, PlantUML
 * dangling Rel'ы, duplicate names при load collision).
 *
 * CLI решает severity: dangling/duplicate/cycle — fail, unknown-kind/
 * self-relation — warn.
 */
export type ModelIssue =
  | { kind: "dangling-relation"; from: string; to: string }
  | {
      kind: "element-in-boundary-not-in-model";
      element: string;
      boundary: string;
    }
  | { kind: "boundary-not-in-model"; parent: string; child: string }
  | { kind: "boundary-cycle"; path: readonly string[] }
  | { kind: "duplicate-element-name"; name: string }
  | { kind: "duplicate-boundary-name"; name: string }
  /** Two distinct elements registered under the same DSL identifier
   * (`api = container "X"` then `api = container "Y"` later). Reference
   * Structurizr throws on this; we surface it as an issue so the linter
   * runs all rules but the user sees the collision. */
  | { kind: "duplicate-identifier"; identifier: string }
  | { kind: "self-relation"; element: string }
  /** A relation between a system or container and something nested in
   * it. It was dropped: a whole does not depend on its own part. */
  | { kind: "relation-to-own-part"; from: string; to: string }
  /** Relations that stop at one of our own systems or containers with
   * nested elements without saying which of those takes part. They are
   * kept and checked; the diagrams of its inside do not show them. */
  | {
      kind: "relations-not-detailed";
      boundary: string;
      relations: readonly { readonly from: string; readonly to: string }[];
    }
  | { kind: "unknown-kind"; element: string; raw: string }
  /**
   * Generic loader-emitted warning — для format-specific сообщений
   * которые не укладываются в фиксированные validation kinds выше.
   * `source` — имя формата ("compose" / "kubernetes" / ...), `code` —
   * sub-classification внутри формата ("version-obsolete" / "extends-
   * unsupported" / etc). Не блокирующее, не приводит к exitCode 1
   * автоматически — CLI текстовый рендер показывает как warn.
   */
  | {
      kind: "loader-warning";
      source: string;
      code: string;
      message: string;
      element?: string;
    };

const KNOWN_KINDS = new Set<ElementKind>([
  "Person",
  "System",
  "Container",
  "ContainerDb",
  "ContainerQueue",
  "Component",
  "ComponentDb",
  "ComponentQueue",
]);

/**
 * Single-pass O(V + E) проверка инвариантов Model. Loader'ы зовут после
 * построения; CLI surfaces issues пользователю с file:line context (если
 * SourceLocation заполнен).
 *
 * Duplicate names ловятся на loader-side (Record overwrites молча) — loader
 * должен явно проверять collision перед insertion и добавлять issue, либо
 * validateModel может опираться на тот факт, что Record не сохранит дубликат.
 * Здесь мы проверяем по уже-построенной Model — duplicates physically не
 * могут быть, но мы оставляем тип в union для loader'а / future use.
 */
export const validateModel = (model: Model): ModelIssue[] => {
  const issues: ModelIssue[] = [];

  // Element-level checks: relations targets, kinds, self-loops
  for (const element of Object.values(model.elements)) {
    if (!KNOWN_KINDS.has(element.kind)) {
      issues.push({
        kind: "unknown-kind",
        element: element.name,
        raw: element.kind,
      });
    }

    checkRelations(model, element.name, element.relations, issues);
  }

  // Boundary-level checks: child element refs, child boundary refs
  for (const boundary of Object.values(model.boundaries)) {
    checkRelations(model, boundary.name, boundary.relations ?? [], issues);
    for (const elementName of boundary.elementNames) {
      if (!(elementName in model.elements)) {
        issues.push({
          kind: "element-in-boundary-not-in-model",
          element: elementName,
          boundary: boundary.name,
        });
      }
    }
    for (const childName of boundary.boundaryNames) {
      if (!(childName in model.boundaries)) {
        issues.push({
          kind: "boundary-not-in-model",
          parent: boundary.name,
          child: childName,
        });
      }
    }
  }

  // Boundary cycle detection: DFS from each root, tracking visit stack
  detectBoundaryCycles(model, issues);
  reportNotDetailed(model, issues);

  return issues;
};

const checkRelations = (
  model: Model,
  from: string,
  relations: readonly Relation[],
  issues: ModelIssue[],
): void => {
  for (const { to } of relations) {
    if (to === from) {
      issues.push({ kind: "self-relation", element: from });
    } else if (!(to in model.elements) && !(to in model.boundaries)) {
      issues.push({ kind: "dangling-relation", from, to });
    }
  }
};

/**
 * One hint per boundary, and only about our own side of a relation: a
 * relation to somebody else's system rightly ends at that system (the C4
 * container diagram shows other systems as a whole), so its containers
 * are never asked for. The receiving side is ours when the caller is a
 * person, an external system or part of the same software system.
 */
const reportNotDetailed = (model: Model, issues: ModelIssue[]): void => {
  const nesting = nestingOf(model);
  const isOurs = (b: Boundary | undefined): b is Boundary =>
    (b?.kind === "System" || b?.kind === "Container") && !nesting.isExternal(b);
  const systemOf = (name: string): string | undefined =>
    [name, ...nesting.ancestorsOf(name)].findLast((n) => {
      const b = boundaryEnd(model, n);
      return b !== undefined && b.kind !== "Enterprise";
    });
  const byBoundary = new Map<string, { from: string; to: string }[]>();
  const report = (boundary: string, from: string, to: string): void => {
    const list = byBoundary.get(boundary) ?? [];
    list.push({ from, to });
    byBoundary.set(boundary, list);
  };
  for (const { from, relation } of allRelations(model)) {
    const { to } = relation;
    const source = boundaryEnd(model, from.name);
    const target = boundaryEnd(model, to);
    if (!source && !target) continue;
    if (nesting.isDetailed(from.name, relation)) continue;
    if (isOurs(source)) report(source.name, from.name, to);
    if (!isOurs(target)) continue;
    const outsider =
      "external" in from
        ? from.kind === "Person" || from.external
        : nesting.isExternal(from);
    const system = systemOf(from.name);
    if (outsider || (system !== undefined && system === systemOf(to))) {
      report(target.name, from.name, to);
    }
  }
  for (const [boundary, relations] of byBoundary) {
    issues.push({ kind: "relations-not-detailed", boundary, relations });
  }
};

const detectBoundaryCycles = (model: Model, issues: ModelIssue[]): void => {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map<string, number>();
  const parent = new Map<string, string>();

  const visit = (name: string): readonly string[] | undefined => {
    color.set(name, GRAY);
    const b = model.boundaries[name];
    if (b) {
      for (const child of b.boundaryNames) {
        const c = color.get(child) ?? WHITE;
        if (c === GRAY) {
          // Found cycle — reconstruct path from `name` back to `child`
          const path: string[] = [child];
          let cursor: string | undefined = name;
          while (cursor !== undefined && cursor !== child) {
            path.unshift(cursor);
            cursor = parent.get(cursor);
          }
          if (cursor === child) path.unshift(child);
          return path;
        }
        if (c === WHITE) {
          parent.set(child, name);
          const cyclePath = visit(child);
          if (cyclePath) return cyclePath;
        }
      }
    }
    color.set(name, BLACK);
    return undefined;
  };

  const seenCycles = new Set<string>();
  for (const root of Object.keys(model.boundaries)) {
    if ((color.get(root) ?? WHITE) !== WHITE) continue;
    const cyclePath = visit(root);
    if (cyclePath) {
      const sig = [...cyclePath]
        .toSorted((a, b) => a.localeCompare(b))
        .join(",");
      if (!seenCycles.has(sig)) {
        seenCycles.add(sig);
        issues.push({ kind: "boundary-cycle", path: cyclePath });
      }
    }
  }
};

// Helper для loader'ов: возвращает true если name уже занят в существующем
// Record (для surfacing duplicate-* issues на этапе сборки).
export const isDuplicateElement = (
  elements: Readonly<Record<string, Element>>,
  name: string,
): boolean => name in elements;
