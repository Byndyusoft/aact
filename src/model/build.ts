import { ancestorsIn, buildParentIndex } from "./nesting";
import { meaningfulTags } from "./tags";
import type {
  Boundary,
  Element,
  Model,
  Relation,
  WorkspaceMetadata,
} from "./types";
import type { ModelIssue } from "./validate";
import { validateModel } from "./validate";

/**
 * Strip implicit styling tags (`Element` / `Container` / `External` /
 * `Relationship` / …) from an element and its relations. Every loader
 * flows through here, so this is the one place that guarantees
 * `Model.tags` holds only user-authored tags — see `./tags.ts`.
 */
const withMeaningfulTags = (e: Element): Element =>
  Object.freeze({
    ...e,
    tags: Object.freeze(meaningfulTags(e.tags)),
    relations: relationsWithMeaningfulTags(e.relations),
  });

const relationsWithMeaningfulTags = (
  relations: readonly Relation[],
): readonly Relation[] =>
  Object.freeze(
    relations.map((r) =>
      Object.freeze({ ...r, tags: Object.freeze(meaningfulTags(r.tags)) }),
    ),
  );

const boundaryWithMeaningfulTags = ({ relations, ...b }: Boundary): Boundary =>
  Object.freeze({
    ...b,
    tags: Object.freeze(meaningfulTags(b.tags)),
    ...(relations && relations.length > 0
      ? { relations: relationsWithMeaningfulTags(relations) }
      : {}),
  });

/**
 * Drops relations between a system or container and something nested in
 * it. The whole does not depend on its own part, Structurizr rejects
 * such a relation, and keeping it would read as a cycle.
 */
const withoutRelationsToOwnParts = (
  input: ModelBuildInput,
  issues: ModelIssue[],
): Pick<ModelBuildInput, "elements" | "boundaries"> => {
  const elementNames = new Set(input.elements.map((e) => e.name));
  const parents = buildParentIndex(input.boundaries);
  const contains = (outer: string, inner: string): boolean =>
    !elementNames.has(outer) && ancestorsIn(parents, inner).includes(outer);
  const clean = <T extends Element | Boundary>(node: T): T => {
    const kept = node.relations?.filter((r) => {
      if (!contains(node.name, r.to) && !contains(r.to, node.name)) return true;
      issues.push({
        kind: "relation-to-own-part",
        from: node.name,
        to: r.to,
      });
      return false;
    });
    return kept?.length === node.relations?.length
      ? node
      : { ...node, relations: kept };
  };
  return {
    elements: input.elements.map((e) => clean(e)),
    boundaries: input.boundaries.map((b) => clean(b)),
  };
};

/**
 * Все loader'ы (PlantUML, Structurizr, Kubernetes, future Mermaid/Compose/
 * LikeC4) строят Model через эту единственную точку. Гарантии:
 *
 *  1. Duplicate name detection — перед insertion'ом в Record. Issue вместо
 *     silent overwrite (что Record делает по умолчанию).
 *  2. Final validateModel pass — dangling refs, boundary cycles, unknown
 *     kinds. Issues аккумулируются с pre-build duplicates.
 *  3. Immutable Model — Object.freeze на elements/boundaries/root names.
 *  4. Stable insertion order — sorted by name для deterministic output
 *     (JSON snapshot тестов, diff-friendly serialization).
 *
 * Tests могут конструировать Model вручную через literal, но через
 * buildModel гарантия проверок одинакова с loader'ами.
 */
export interface ModelBuildInput {
  readonly elements: readonly Element[];
  readonly boundaries: readonly Boundary[];
  readonly rootBoundaryNames: readonly string[];
  /** Workspace-level metadata (name, description, extends target).
   *  Optional — formats without a workspace header omit it. */
  readonly workspace?: WorkspaceMetadata;
  /** Issues найденные loader'ом до сборки (parse errors etc.) — добавляются к ModelIssue'ам валидации. */
  readonly preIssues?: readonly ModelIssue[];
}

export interface ModelBuildResult {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
}

export const buildModel = (input: ModelBuildInput): ModelBuildResult => {
  const issues: ModelIssue[] = [...(input.preIssues ?? [])];
  const { elements, boundaries } = withoutRelationsToOwnParts(input, issues);

  const elementMap: Record<string, Element> = Object.create(null) as Record<
    string,
    Element
  >;
  for (const e of [...elements].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (e.name in elementMap) {
      issues.push({ kind: "duplicate-element-name", name: e.name });
      continue;
    }
    elementMap[e.name] = withMeaningfulTags(e);
  }

  const boundaryMap: Record<string, Boundary> = Object.create(null) as Record<
    string,
    Boundary
  >;
  for (const b of [...boundaries].toSorted((x, y) =>
    x.name.localeCompare(y.name),
  )) {
    if (b.name in boundaryMap) {
      issues.push({ kind: "duplicate-boundary-name", name: b.name });
      continue;
    }
    boundaryMap[b.name] = boundaryWithMeaningfulTags(b);
  }

  const model: Model = Object.freeze({
    elements: Object.freeze(elementMap),
    boundaries: Object.freeze(boundaryMap),
    rootBoundaryNames: Object.freeze([...input.rootBoundaryNames]),
    ...(input.workspace ? { workspace: Object.freeze(input.workspace) } : {}),
  });

  return {
    model,
    issues: Object.freeze([...issues, ...validateModel(model)]),
  };
};
