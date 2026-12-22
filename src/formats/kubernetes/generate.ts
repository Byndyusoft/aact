import YAML from "yaml";

import type { Boundary, Element, Model, Relation } from "../../model";
import {
  allRelations,
  getBoundary,
  getElement,
  isDatabaseKind,
} from "../../model";
import { humanizeName } from "../_shared/humanize";
import type { FormatOutput, GenerateIssue } from "../types";
import { FormatGenerationError } from "../types";

export interface KubernetesGenerateOptions {
  /** Container port for non-database workloads (default 8080). */
  readonly defaultPort?: number;
  /** DB connection string template; `{service}` / `{db}` are substituted
   *  (default `postgresql://app:secret@{service}:5432/{db}`). */
  readonly dbConnectionTemplate?: string;
}

/**
 * Model → real, `kubectl apply`-able Kubernetes manifests (targets the
 * current stable API: `apps/v1` Deployment / StatefulSet, `v1` Service /
 * Namespace). One file per workload (Deployment|StatefulSet + its
 * Service), plus `_namespaces.yaml` for the boundaries and
 * `_externals.yaml` with one `ExternalName` Service per external system
 * a workload calls. The `_` prefix keeps them clear of workload file
 * names (DNS-1123 names have no `_`) and sorts the namespaces first, so
 * `kubectl apply -f .` creates them before anything lands in them.
 *
 * This is a **scaffold**, not a deployment source of truth: the C4 model
 * carries no resources / probes / secrets / ingress, so those are left
 * for your Helm / Kustomize setup. What it does capture round-trips —
 * `aact.*` annotations preserve kind / label / technology / tags / link /
 * element name, and relations become env-var service references that
 * `load` reads back. `generate` → `load` → `generate` is a fixed point:
 * every annotation and env var written is one `load` reads back.
 *
 * A container modelled as a Container boundary holding components is
 * deployed as one workload; its components' relations become the
 * workload's. Everything with no Kubernetes counterpart — persons,
 * other non-deployable elements, relation descriptions — is reported
 * through `FormatOutput.issues`.
 */

const trimDashes = (value: string): string => {
  let start = 0;
  let end = value.length;
  while (value[start] === "-") start++;
  while (end > start && value[end - 1] === "-") end--;
  return value.slice(start, end);
};

const toKebab = (name: string): string => {
  const normalized = trimDashes(
    [...name.toLowerCase()]
      .map((char) => (/[a-z0-9]/u.test(char) ? char : "-"))
      .join(""),
  );
  const truncated = trimDashes(normalized.slice(0, 63));
  if (truncated.length === 0) {
    throw new FormatGenerationError(
      `Kubernetes cannot derive a DNS-1123 name from ${JSON.stringify(name)}. Rename the element or boundary using lowercase letters, digits, or hyphens.`,
      { name },
    );
  }
  return truncated;
};
const toEnvKey = (name: string): string =>
  name.replaceAll("-", "_").toUpperCase();
const serviceName = (kebab: string): string =>
  `${trimDashes(kebab.slice(0, 59))}-svc`;

const isDeployable = (e: Element): boolean =>
  !e.external &&
  (e.kind === "Container" ||
    e.kind === "ContainerDb" ||
    e.kind === "ContainerQueue");

const isComponent = (e: Element): boolean =>
  e.kind === "Component" ||
  e.kind === "ComponentDb" ||
  e.kind === "ComponentQueue";

const workloadKind = (kind: Element["kind"]): "Deployment" | "StatefulSet" =>
  kind === "ContainerDb" || kind === "ContainerQueue"
    ? "StatefulSet"
    : "Deployment";

/** A bare technology label (`PostgreSQL`, `Node.js`) isn't an image; only
 *  treat it as one when it carries an image marker (`:tag` or `registry/`). */
const looksLikeImage = (tech: string): boolean =>
  !tech.includes(" ") && (tech.includes(":") || tech.includes("/"));

const imageFor = (e: Element): string => {
  const tech = e.technology?.trim();
  if (tech && looksLikeImage(tech)) return tech.toLowerCase();
  if (isDatabaseKind(e.kind)) return "postgres:16";
  if (e.kind === "ContainerQueue") return "rabbitmq:3";
  return `${toKebab(e.name)}:latest`;
};

const portFor = (e: Element, defaultPort: number): number => {
  if (e.kind === "ContainerDb") return 5432;
  if (e.kind === "ContainerQueue") return 5672;
  return defaultPort;
};

const assertUniqueDnsNames = (
  names: readonly string[],
  kind: "element" | "boundary",
  normalize: (name: string) => string = toKebab,
): void => {
  const originalsByNormalized = new Map<string, string>();
  for (const name of names) {
    const normalized = normalize(name);
    const previous = originalsByNormalized.get(normalized);
    if (previous && previous !== name) {
      throw new FormatGenerationError(
        `Kubernetes DNS-1123 name collision: ${JSON.stringify(previous)} and ${JSON.stringify(name)} both normalize to ${JSON.stringify(normalized)}. Rename one of them.`,
        { kind, first: previous, second: name, normalized },
      );
    }
    originalsByNormalized.set(normalized, name);
  }
};

const aactAnnotations = (e: Element): Record<string, string> => {
  const kebab = toKebab(e.name);
  return {
    // Pin the C4 kind: a placeholder image alone wouldn't round-trip it.
    "aact.kind": e.kind,
    // The loader falls back to humanizing the name; pin anything else.
    ...(e.label === humanizeName(e.name) ? {} : { "aact.label": e.label }),
    // Always pinned: with no technology the image is a placeholder
    // (`<name>:latest`, `postgres:16`), and the loader would otherwise
    // derive a technology from it — breaking generate → load → generate.
    "aact.technology": e.technology ?? "",
    ...(e.description ? { "aact.description": e.description } : {}),
    ...(e.tags.length > 0 ? { "aact.tags": e.tags.join(",") } : {}),
    ...(e.link ? { "aact.link": e.link } : {}),
    // The Model name carries underscores DNS-1123 can't; preserve it.
    ...(kebab === e.name ? {} : { "aact.element": e.name }),
  };
};

/* ------------------------------------------------------------------ */
/*  Planning — what becomes a workload, where it lives                */
/* ------------------------------------------------------------------ */

interface Plan {
  /** Deployable elements, Container boundaries folded in included. */
  readonly workloads: readonly Element[];
  /** External elements a workload calls → ExternalName Services. */
  readonly externals: readonly Element[];
  /** Emitted element name → namespace (kebab). */
  readonly namespaceOf: ReadonlyMap<string, string>;
  /** Boundary names that became namespaces. */
  readonly namespaceBoundaries: readonly string[];
  /** Container boundaries emitted as workloads. */
  readonly folded: ReadonlySet<string>;
  /** Component name → the folded boundary that deploys it. */
  readonly ownerOf: ReadonlyMap<string, string>;
}

/** Parent boundary of every element and boundary. */
const parentIndex = (model: Model): Map<string, string> => {
  const parents = new Map<string, string>();
  for (const b of Object.values(model.boundaries)) {
    for (const n of [...b.elementNames, ...b.boundaryNames]) {
      parents.set(n, b.name);
    }
  }
  return parents;
};

/**
 * Container boundaries that are deployed as a workload: they hold
 * components (directly or through nested non-container boundaries) and
 * no deployable element of their own. Returns component → owner.
 */
const foldContainerBoundaries = (
  model: Model,
): { folded: Set<string>; ownerOf: Map<string, string> } => {
  const folded = new Set<string>();
  const ownerOf = new Map<string, string>();
  const componentsUnder = (b: Boundary): string[] => [
    ...b.elementNames.filter((n) => {
      const e = getElement(model, n);
      return e !== undefined && isComponent(e);
    }),
    ...b.boundaryNames.flatMap((n) => {
      const child = getBoundary(model, n);
      return child && child.kind !== "Container" ? componentsUnder(child) : [];
    }),
  ];
  for (const b of Object.values(model.boundaries)) {
    if (b.kind !== "Container") continue;
    const ownWorkloads = b.elementNames.some((n) => {
      const e = getElement(model, n);
      return e !== undefined && isDeployable(e);
    });
    const components = componentsUnder(b);
    if (ownWorkloads || components.length === 0) continue;
    folded.add(b.name);
    for (const c of components) ownerOf.set(c, b.name);
  }
  return { folded, ownerOf };
};

const ROLE_KINDS = {
  database: "ContainerDb",
  queue: "ContainerQueue",
  service: "Container",
} as const;

const plan = (model: Model): Plan => {
  const parents = parentIndex(model);
  const { folded, ownerOf } = foldContainerBoundaries(model);
  const resolve = (name: string): string => ownerOf.get(name) ?? name;

  // A folded boundary's workload takes over its components' relations.
  const liftedRelations = new Map<string, Relation[]>();
  for (const e of Object.values(model.elements)) {
    const owner = ownerOf.get(e.name);
    if (owner === undefined) continue;
    const list = liftedRelations.get(owner) ?? [];
    list.push(...e.relations);
    liftedRelations.set(owner, list);
  }
  for (const name of folded) {
    const own = model.boundaries[name].relations ?? [];
    liftedRelations.set(name, [...own, ...(liftedRelations.get(name) ?? [])]);
  }
  const retarget = (from: string, relations: readonly Relation[]) =>
    relations
      .map((r) => ({ ...r, to: resolve(r.to) }))
      .filter((r) => r.to !== from);

  const foldedWorkloads: Element[] = [...folded].map((name) => {
    const b = model.boundaries[name];
    return {
      name,
      label: b.label,
      kind: ROLE_KINDS[b.role ?? "service"],
      external: false,
      ...(b.technology ? { technology: b.technology } : {}),
      description: b.description ?? "",
      tags: b.tags,
      relations: retarget(name, liftedRelations.get(name) ?? []),
      ...(b.link ? { link: b.link } : {}),
    };
  });
  const workloads = [
    ...Object.values(model.elements)
      .filter(isDeployable)
      .map((e) => ({ ...e, relations: retarget(e.name, e.relations) })),
    ...foldedWorkloads,
  ];

  // Namespace = the boundary a workload sits in.
  const namespaceOf = new Map<string, string>();
  const namespaceBoundaries = new Set<string>();
  const setNamespace = (name: string): void => {
    const boundary = parents.get(name);
    if (boundary === undefined) return;
    namespaceOf.set(name, toKebab(boundary));
    namespaceBoundaries.add(boundary);
  };
  for (const w of workloads) setNamespace(w.name);

  // External systems the workloads call — emitted as ExternalName
  // Services so the relation (and the system) survive generate → load.
  // An ExternalName Service only resolves by short name from its own
  // namespace: it goes into its own boundary's namespace, else its first
  // caller's; callers elsewhere address it as `<name>.<namespace>`.
  const callers = new Map<string, string[]>();
  for (const w of workloads) {
    for (const r of w.relations) {
      if (model.elements[r.to]?.external !== true) continue;
      const list = callers.get(r.to) ?? [];
      list.push(w.name);
      callers.set(r.to, list);
    }
  }
  const externals = Object.values(model.elements).filter((e) =>
    callers.has(e.name),
  );
  for (const e of externals) {
    if (parents.has(e.name)) {
      setNamespace(e.name);
      continue;
    }
    const [callerNamespace] = (callers.get(e.name) ?? [])
      .map((c) => namespaceOf.get(c))
      .filter((ns): ns is string => ns !== undefined)
      .toSorted((a, b) => a.localeCompare(b));
    if (callerNamespace) namespaceOf.set(e.name, callerNamespace);
  }

  return {
    workloads,
    externals,
    namespaceOf,
    namespaceBoundaries: [...namespaceBoundaries],
    folded,
    ownerOf,
  };
};

/* ------------------------------------------------------------------ */
/*  Manifests                                                         */
/* ------------------------------------------------------------------ */

/**
 * Namespace of a boundary. Its name, label and the rest go into `aact.*`
 * annotations — a DNS-1123 name or a Kubernetes label value cannot hold
 * "Billing & Orders" — and only when they differ from what `load` derives
 * from the namespace itself.
 */
const buildNamespace = (
  ns: string,
  model: Model,
  plan: Plan,
): Record<string, unknown> => {
  const boundary = plan.namespaceBoundaries
    .filter((name) => toKebab(name) === ns)
    .map((name) => getBoundary(model, name))
    .at(0);
  const annotations: Record<string, string> =
    boundary === undefined
      ? {}
      : {
          ...(boundary.name === ns ? {} : { "aact.element": boundary.name }),
          ...(boundary.kind === "System" ? {} : { "aact.kind": boundary.kind }),
          ...(boundary.label === humanizeName(boundary.name)
            ? {}
            : { "aact.label": boundary.label }),
          ...(boundary.description
            ? { "aact.description": boundary.description }
            : {}),
          ...(boundary.tags.length > 0
            ? { "aact.tags": boundary.tags.join(",") }
            : {}),
          ...(boundary.link ? { "aact.link": boundary.link } : {}),
        };
  return {
    apiVersion: "v1",
    kind: "Namespace",
    metadata: {
      name: ns,
      ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
    },
  };
};

/** Service host as seen from `fromNamespace`: the short name inside the
 *  same namespace, `<service>.<namespace>` across namespaces. */
const hostFor = (
  service: string,
  targetNamespace: string | undefined,
  fromNamespace: string | undefined,
): string =>
  targetNamespace === undefined || targetNamespace === fromNamespace
    ? service
    : `${service}.${targetNamespace}`;

const buildEnvVar = (
  relation: Relation,
  target: Element | undefined,
  emitted: ReadonlySet<string>,
  plan: Plan,
  fromNamespace: string | undefined,
  defaultPort: number,
  dbTemplate: string,
): { name: string; value: string } | undefined => {
  // Only targets that exist in the output (a workload or an
  // ExternalName Service) — anything else `load` couldn't resolve back.
  if (!target || !emitted.has(target.name)) return undefined;
  const targetKebab = toKebab(target.name);
  const svc = serviceName(targetKebab);
  const upper = toEnvKey(targetKebab);
  const targetNamespace = plan.namespaceOf.get(target.name);

  if (target.external) {
    // Addresses the ExternalName Service emitted for the target.
    const host = hostFor(targetKebab, targetNamespace, fromNamespace);
    return { name: `${upper}_URL`, value: `https://${host}` };
  }
  const host = hostFor(svc, targetNamespace, fromNamespace);
  if (isDatabaseKind(target.kind)) {
    const value = dbTemplate
      .replaceAll("{service}", host)
      .replaceAll("{db}", targetKebab)
      .replaceAll("{name}", targetKebab);
    return { name: `${upper}_URL`, value };
  }
  return {
    name: `${upper}_URL`,
    value: `http://${host}:${portFor(target, defaultPort)}`,
  };
};

/**
 * An external system a workload calls → `Service` of `type: ExternalName`,
 * the Kubernetes idiom for an out-of-cluster dependency. `aact.external`
 * marks it so `load` reads it back as an external element.
 */
const buildExternalService = (
  e: Element,
  namespace: string | undefined,
): Record<string, unknown> => {
  const kebab = toKebab(e.name);
  // No image here, so an absent technology needs no empty-string pin.
  const { "aact.technology": technology, ...rest } = aactAnnotations(e);
  const annotations = {
    "aact.external": "true",
    ...rest,
    ...(technology ? { "aact.technology": technology } : {}),
  };
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: kebab,
      ...(namespace ? { namespace } : {}),
      annotations,
    },
    spec: { type: "ExternalName", externalName: kebab },
  };
};

const buildWorkload = (
  e: Element,
  elements: ReadonlyMap<string, Element>,
  plan: Plan,
  emitted: ReadonlySet<string>,
  defaultPort: number,
  dbTemplate: string,
): Record<string, unknown> => {
  const kebab = toKebab(e.name);
  const kind = workloadKind(e.kind);
  const port = portFor(e, defaultPort);
  const namespace = plan.namespaceOf.get(e.name);

  const byName = new Map<string, { name: string; value: string }>();
  for (const r of e.relations) {
    const v = buildEnvVar(
      r,
      elements.get(r.to),
      emitted,
      plan,
      namespace,
      defaultPort,
      dbTemplate,
    );
    if (v && !byName.has(v.name)) byName.set(v.name, v);
  }
  const env = [...byName.values()].toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );

  const container: Record<string, unknown> = {
    name: kebab,
    image: imageFor(e),
    ports: [{ containerPort: port }],
    ...(env.length > 0 ? { env } : {}),
  };

  const spec: Record<string, unknown> = {
    replicas: 1,
    selector: { matchLabels: { app: kebab } },
    ...(kind === "StatefulSet" ? { serviceName: serviceName(kebab) } : {}),
    template: {
      metadata: { labels: { app: kebab } },
      spec: { containers: [container] },
    },
  };

  return {
    apiVersion: "apps/v1",
    kind,
    metadata: {
      name: kebab,
      ...(namespace ? { namespace } : {}),
      annotations: aactAnnotations(e),
    },
    spec,
  };
};

const buildService = (
  e: Element,
  namespace: string | undefined,
  defaultPort: number,
): Record<string, unknown> => {
  const kebab = toKebab(e.name);
  const port = portFor(e, defaultPort);
  return {
    apiVersion: "v1",
    kind: "Service",
    metadata: {
      name: serviceName(kebab),
      ...(namespace ? { namespace } : {}),
    },
    spec: {
      selector: { app: kebab },
      ports: [{ port, targetPort: port }],
    },
  };
};

const stringifyDocs = (docs: readonly unknown[]): string =>
  docs.map((d) => YAML.stringify(d)).join("---\n");

/* ------------------------------------------------------------------ */
/*  Issues — what the manifests do not represent                      */
/* ------------------------------------------------------------------ */

const issue = (
  code: string,
  what: string,
  subjects: readonly string[],
): GenerateIssue => ({
  source: "kubernetes",
  code,
  message: `Kubernetes has no representation for ${what}; not emitted: ${subjects.join(", ")}`,
  subjects,
});

const sorted = (names: Iterable<string>): string[] =>
  [...new Set(names)].toSorted((a, b) => a.localeCompare(b));

const collectIssues = (
  model: Model,
  plan: Plan,
  emitted: ReadonlySet<string>,
): readonly GenerateIssue[] => {
  const elements = Object.values(model.elements);
  const persons = elements.filter((e) => e.kind === "Person");
  const folded = elements.filter((e) => plan.ownerOf.has(e.name));
  const dropped = elements.filter(
    (e) =>
      e.kind !== "Person" && !emitted.has(e.name) && !plan.ownerOf.has(e.name),
  );
  const workloadNames = new Set(plan.workloads.map((w) => w.name));
  const resolve = (n: string): string => plan.ownerOf.get(n) ?? n;
  const relationsDropped: string[] = [];
  const detailsDropped: string[] = [];
  for (const { from: source, relation: r } of allRelations(model)) {
    const subject = `${source.name} -> ${r.to}`;
    const from = resolve(source.name);
    const to = resolve(r.to);
    if (!workloadNames.has(from) || !emitted.has(to) || from === to) {
      relationsDropped.push(subject);
      continue;
    }
    if (
      r.description ||
      r.technology ||
      r.tags.length > 0 ||
      r.link ||
      Object.keys(r.properties ?? {}).length > 0
    ) {
      detailsDropped.push(subject);
    }
  }
  const used = new Set([...plan.namespaceBoundaries, ...plan.folded]);
  const boundaries = Object.keys(model.boundaries).filter((b) => !used.has(b));

  const entries: [string, string, string[]][] = [
    ["persons-dropped", "persons", sorted(persons.map((e) => e.name))],
    [
      "elements-dropped",
      "systems, components outside a container boundary, or external systems no workload calls",
      sorted(dropped.map((e) => e.name)),
    ],
    [
      "components-folded",
      "components (deployed as their container boundary's workload)",
      sorted(folded.map((e) => e.name)),
    ],
    [
      "relations-dropped",
      "relations that do not run from a workload to an emitted element",
      sorted(relationsDropped),
    ],
    [
      "relation-details-dropped",
      "relation description / technology / tags / link (an env var only names the target)",
      sorted(detailsDropped),
    ],
    [
      "boundaries-dropped",
      "boundaries that hold no workload",
      sorted(boundaries),
    ],
  ];
  return entries
    .filter((entry) => entry[2].length > 0)
    .map(([code, what, subjects]) => issue(code, what, subjects));
};

/* ------------------------------------------------------------------ */
/*  Entry point                                                       */
/* ------------------------------------------------------------------ */

export const generate = (
  model: Model,
  options?: KubernetesGenerateOptions,
): FormatOutput => {
  const defaultPort = options?.defaultPort ?? 8080;
  const dbTemplate =
    options?.dbConnectionTemplate ??
    "postgresql://app:secret@{service}:5432/{db}";

  const p = plan(model);
  const { workloads, externals } = p;
  const externalNames = new Set(externals.map((e) => e.name));
  const named = [...workloads, ...externals].map((e) => e.name);
  assertUniqueDnsNames(named, "element");
  // Service names share one DNS namespace: `<workload>-svc` and `<external>`.
  assertUniqueDnsNames(named, "element", (name) =>
    externalNames.has(name) ? toKebab(name) : serviceName(toKebab(name)),
  );
  assertUniqueDnsNames(p.namespaceBoundaries, "boundary");

  const emitted = new Set(named);
  const elements = new Map<string, Element>([
    ...Object.entries(model.elements),
    ...workloads.map((w): [string, Element] => [w.name, w]),
  ]);

  const workloadFiles = workloads
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map((e) => ({
      path: `${toKebab(e.name)}.yaml`,
      content: stringifyDocs([
        buildWorkload(e, elements, p, emitted, defaultPort, dbTemplate),
        buildService(e, p.namespaceOf.get(e.name), defaultPort),
      ]),
    }));

  const namespaces = sorted(
    named
      .map((n) => p.namespaceOf.get(n))
      .filter((ns): ns is string => ns !== undefined),
  );
  const namespaceFiles =
    namespaces.length > 0
      ? [
          {
            path: "_namespaces.yaml",
            content: stringifyDocs(
              namespaces.map((ns) => buildNamespace(ns, model, p)),
            ),
          },
        ]
      : [];

  const externalFiles =
    externals.length > 0
      ? [
          {
            path: "_externals.yaml",
            content: stringifyDocs(
              externals
                .toSorted((a, b) => a.name.localeCompare(b.name))
                .map((e) => buildExternalService(e, p.namespaceOf.get(e.name))),
            ),
          },
        ]
      : [];

  const issues = collectIssues(model, p, emitted);
  return {
    files: [...namespaceFiles, ...workloadFiles, ...externalFiles],
    ...(issues.length > 0 ? { issues } : {}),
  };
};
