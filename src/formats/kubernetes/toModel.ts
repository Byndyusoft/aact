import type {
  Boundary,
  BoundaryKind,
  Element,
  ElementKind,
  Model,
  ModelIssue,
} from "../../model";
import { buildModel } from "../../model";
import { humanizeName } from "../_shared/humanize";
import { compileImageHeuristic, matchesGlob } from "../_shared/imageHeuristic";
import { parseCsvTags } from "../_shared/tags";
import {
  parseExternalFlag,
  parseSkipFlag,
  resolveAnnotationKeys,
} from "./annotations";
import { classify } from "./classify";
import {
  inferElementKindFromManifest,
  technologyFromManifest,
} from "./inferKind";
import { operatorOf } from "./operators";
import { buildRelationsFor, collectConfigSources } from "./relations";
import { buildServiceMap, serviceKey } from "./serviceMap";
import type {
  KubernetesLoadOptions,
  ParsedManifest,
  ResolvedOptions,
} from "./types";

/**
 * What each namespace's boundary is called. Two claiming one name would
 * lose a boundary, so the later one goes by its own; that may in turn
 * take the name from a third, hence the loop.
 */
const namespaceNames = (
  namespaces: readonly string[],
  overrideOf: (namespace: string) => string | undefined,
): ReadonlyMap<string, string> => {
  const names = new Map(namespaces.map((ns) => [ns, overrideOf(ns) || ns]));
  let isSettled = false;
  while (!isSettled) {
    isSettled = true;
    const taken = new Set(namespaces.filter((ns) => names.get(ns) === ns));
    for (const [ns, name] of names) {
      if (name === ns) continue;
      if (taken.has(name)) {
        names.set(ns, ns);
        isSettled = false;
      }
      taken.add(name);
    }
  }
  return names;
};

/**
 * ParsedManifest[] → C4 Model.
 *
 * Phase B (foundation):
 *  - workload kinds → Element { kind from image heuristic }
 *  - namespace → Boundary { kind: System }, workloads вкладываются в
 *    свой namespace boundary
 *  - aact.* annotation overrides (element name / kind / label /
 *    description / technology / tags / external / link / skip)
 *  - skip patterns + per-resource `aact.skip`
 *  - namespace filter
 *  - relations через Service selectors, env-vars, ConfigMap / Secret и
 *    `aact.depends-on`
 */

export interface ToModelInput {
  readonly manifests: readonly ParsedManifest[];
  readonly options?: KubernetesLoadOptions;
}

export interface ToModelOutput {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
}

const VALID_ELEMENT_KINDS = new Set<ElementKind>([
  "Person",
  "System",
  "Container",
  "ContainerDb",
  "ContainerQueue",
  "Component",
  "ComponentDb",
  "ComponentQueue",
]);

const isElementKind = (raw: string): raw is ElementKind =>
  (VALID_ELEMENT_KINDS as ReadonlySet<string>).has(raw);

const resolveOptions = (
  user: KubernetesLoadOptions | undefined,
): ResolvedOptions => {
  return Object.freeze({
    annotations: resolveAnnotationKeys(user),
    namespaces:
      user?.namespaces && user.namespaces.length > 0
        ? Object.freeze([...user.namespaces])
        : undefined,
    skip: Object.freeze([...(user?.skip ?? [])]),
    imageHeuristic: compileImageHeuristic(user?.imageHeuristic),
  });
};

const isSkipped = (
  manifest: ParsedManifest,
  resolved: ResolvedOptions,
): boolean => {
  if (parseSkipFlag(manifest.metadata.annotations[resolved.annotations.skip])) {
    return true;
  }
  for (const pattern of resolved.skip) {
    if (matchesGlob(manifest.metadata.name, pattern)) return true;
  }
  return false;
};

const isInNamespaceFilter = (
  manifest: ParsedManifest,
  resolved: ResolvedOptions,
): boolean => {
  if (resolved.namespaces === undefined) return true;
  // Manifest без namespace (cluster-scoped или omitted) — включается
  // только если filter содержит "default" ИЛИ namespace опущен.
  const ns = manifest.metadata.namespace ?? "default";
  return resolved.namespaces.includes(ns);
};

/* ------------------------------------------------------------------ */
/*  Element building                                                  */
/* ------------------------------------------------------------------ */

const deriveElementName = (
  manifest: ParsedManifest,
  resolved: ResolvedOptions,
): string => {
  const annot = manifest.metadata.annotations;
  return annot[resolved.annotations.element]?.trim() ?? manifest.metadata.name;
};

/**
 * `Service` of `type: ExternalName` annotated `aact.external: "true"` —
 * an out-of-cluster dependency (`generate` writes these for external
 * systems). Opt-in by annotation: a bare ExternalName is often just a
 * DNS alias inside the cluster.
 */
const isExternalService = (
  manifest: ParsedManifest,
  resolved: ResolvedOptions,
): boolean =>
  classify(manifest) === "service" &&
  manifest.spec?.type === "ExternalName" &&
  parseExternalFlag(
    manifest.metadata.annotations[resolved.annotations.external],
  );

/** Hosts that lead to an element without a Service that selects it. */
const ownServices = (manifest: ParsedManifest): readonly string[] => {
  const { name } = manifest.metadata;
  // External, or Knative's: a `Service` that is the element itself.
  if (manifest.kind === "Service") return [name];
  return operatorOf(manifest)?.services(name) ?? [];
};

const buildElement = (
  manifest: ParsedManifest,
  resolved: ResolvedOptions,
  relations: readonly import("../../model").Relation[],
): Element => {
  const annot = manifest.metadata.annotations;
  const keys = resolved.annotations;

  const elementName = deriveElementName(manifest, resolved);
  const label = annot[keys.label]?.trim() || humanizeName(elementName);
  const description = annot[keys.description] ?? "";
  // A present-but-empty annotation means "no technology" — `generate`
  // writes it for placeholder images, which must not become technology.
  const technology = Object.hasOwn(annot, keys.technology)
    ? annot[keys.technology].trim() || undefined
    : technologyFromManifest(manifest);
  const external = parseExternalFlag(annot[keys.external]);
  const link = annot[keys.link];
  const tags = parseCsvTags(annot[keys.tags] ?? "");

  const kindOverride = annot[keys.kind]?.trim();
  const fallbackKind: ElementKind = isExternalService(manifest, resolved)
    ? "System"
    : inferElementKindFromManifest(manifest, resolved.imageHeuristic);
  const kind: ElementKind =
    kindOverride && isElementKind(kindOverride) ? kindOverride : fallbackKind;

  return Object.freeze({
    name: elementName,
    label,
    kind,
    external,
    description,
    ...(technology ? { technology } : {}),
    tags: Object.freeze(tags),
    relations: Object.freeze([...relations]),
    ...(link && link.length > 0 ? { link } : {}),
    ...(manifest.sourceLocation
      ? { sourceLocation: manifest.sourceLocation }
      : {}),
  } satisfies Element);
};

/* ------------------------------------------------------------------ */
/*  Namespace → Boundary                                              */
/* ------------------------------------------------------------------ */

const BOUNDARY_KINDS: ReadonlySet<string> = new Set<BoundaryKind>([
  "System",
  "Container",
  "Component",
  "Enterprise",
]);

const isBoundaryKind = (value: string | undefined): value is BoundaryKind =>
  value !== undefined && BOUNDARY_KINDS.has(value);

/**
 * `aact.*` annotations of the Namespace manifest describe the boundary
 * the same way workload annotations describe an element. Without the
 * manifest (or the annotations) everything derives from the namespace.
 */
const buildNamespaceBoundary = (
  name: string,
  annotations: ParsedManifest["metadata"]["annotations"],
  elementNames: readonly string[],
  keys: ResolvedOptions["annotations"],
): Boundary => {
  const kind = annotations[keys.kind]?.trim();
  const description = annotations[keys.description];
  const link = annotations[keys.link];
  return Object.freeze({
    name,
    label: annotations[keys.label]?.trim() || humanizeName(name),
    kind: isBoundaryKind(kind) ? kind : "System",
    ...(description ? { description } : {}),
    tags: Object.freeze(parseCsvTags(annotations[keys.tags] ?? "")),
    elementNames: Object.freeze([...elementNames]),
    boundaryNames: Object.freeze([]),
    ...(link ? { link } : {}),
  });
};

/* ------------------------------------------------------------------ */
/*  Orchestration                                                     */
/* ------------------------------------------------------------------ */

export const toModel = (input: ToModelInput): ToModelOutput => {
  const resolved = resolveOptions(input.options);
  const issues: ModelIssue[] = [];

  const workloads = input.manifests.filter(
    (m) => classify(m) === "workload" || isExternalService(m, resolved),
  );
  const visible = workloads.filter(
    (m) => isInNamespaceFilter(m, resolved) && !isSkipped(m, resolved),
  );

  // Pre-pass: derive element name для каждого visible workload'а, чтобы
  // serviceMap резолвил selector → element name (не raw metadata.name).
  // Это нужно потому что aact.element annotation может переименовать.
  const workloadElementNames = new Map<ParsedManifest, string>();
  const dedupedManifests: ParsedManifest[] = [];
  const seenNames = new Set<string>();
  for (const manifest of visible) {
    const name = deriveElementName(manifest, resolved);
    if (seenNames.has(name)) {
      issues.push({
        kind: "loader-warning",
        source: "kubernetes",
        code: "duplicate-element",
        message: `Duplicate element "${name}" — ${manifest.kind} at ${manifest.filePath} ignored.`,
        element: name,
      });
      continue;
    }
    seenNames.add(name);
    workloadElementNames.set(manifest, name);
    dedupedManifests.push(manifest);
  }

  const workloadMap = buildServiceMap(input.manifests, workloadElementNames);
  const byName = new Map(workloadMap.byName);
  for (const [manifest, name] of workloadElementNames) {
    for (const service of ownServices(manifest)) {
      byName.set(serviceKey(service, manifest.metadata.namespace), [name]);
    }
  }
  const serviceMap = { ...workloadMap, byName };
  const configSources = collectConfigSources(input.manifests);

  const elements: Element[] = [];
  const namespaceMembers = new Map<string, string[]>();

  for (const manifest of dedupedManifests) {
    const name = workloadElementNames.get(manifest);
    if (name === undefined) continue;
    const relations = buildRelationsFor(
      manifest,
      name,
      serviceMap,
      resolved.annotations,
      configSources,
    );
    const rawKind =
      manifest.metadata.annotations[resolved.annotations.kind]?.trim();
    if (rawKind && !isElementKind(rawKind)) {
      issues.push({ kind: "unknown-kind", element: name, raw: rawKind });
    }
    const element = buildElement(manifest, resolved, relations);
    elements.push(element);

    // Только если namespace явно задан — группируем в Boundary.
    // Cluster-scoped или namespace-omitted workloads остаются на root.
    if (manifest.metadata.namespace !== undefined) {
      const ns = manifest.metadata.namespace;
      const members = namespaceMembers.get(ns) ?? [];
      members.push(element.name);
      namespaceMembers.set(ns, members);
    }
  }

  const namespaceAnnotations = new Map(
    input.manifests
      .filter((m) => classify(m) === "namespace")
      .map((m) => [m.metadata.name, m.metadata.annotations]),
  );
  const names = namespaceNames(
    [...namespaceMembers.keys()].toSorted((a, b) => a.localeCompare(b)),
    (ns) =>
      namespaceAnnotations.get(ns)?.[resolved.annotations.element]?.trim(),
  );
  const boundaries: Boundary[] = [];
  const rootBoundaryNames: string[] = [];
  for (const [ns, members] of [...namespaceMembers.entries()].toSorted(
    ([a], [b]) => a.localeCompare(b),
  )) {
    const annotations = namespaceAnnotations.get(ns) ?? {};
    const name = names.get(ns) ?? ns;
    boundaries.push(
      buildNamespaceBoundary(name, annotations, members, resolved.annotations),
    );
    rootBoundaryNames.push(name);
  }

  const built = buildModel({ elements, boundaries, rootBoundaryNames });
  return {
    model: built.model,
    issues: [...built.issues, ...issues],
  };
};
