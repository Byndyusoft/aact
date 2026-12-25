import type { Relation } from "../../model";
import { hostsInEnvVar } from "../_shared/envRefs";
import { parseCsvTags } from "../_shared/tags";
import { getPodSpec, getPodTemplate } from "./classify";
import type { ServiceMap } from "./serviceMap";
import { resolveService, resolveServiceVar } from "./serviceMap";
import type { ParsedManifest, ResolvedAnnotationKeys } from "./types";

/**
 * Relation discovery для k8s workloads.
 *
 * Стратегия:
 *  1. `aact.depends-on` annotation (CSV element names) — authoritative.
 *     Если задан, используем ТОЛЬКО его, не парсим env-vars.
 *  2. Env-var heuristic: `env[].value`, а также значения из ConfigMap и
 *     Secret (`envFrom`, `configMapKeyRef`, `secretKeyRef`), если их
 *     манифесты есть среди загруженных. Hosts из значения достаёт
 *     `hostsInEnvVar`; те, что совпали с именем Service, дают Relation к
 *     workload'у который этот Service exposes.
 *
 * Подход согласован с реальностью k8s — service discovery там через
 * env / DNS, а не explicit edges в манифестах. Heuristic noisy на
 * вырожденных манифестах, поэтому есть authoritative override.
 *
 * Self-relations (`workload → workload`) и duplicates суммированы
 * автоматически (Set on target name + skip self).
 */

/** The value of `metadata.namespace` when the manifest names none: the
 *  namespace is the pod's own, whichever that is. No Service or namespace
 *  can be called so. */
const OWN_NAMESPACE = "_own_";

interface ServiceAddress {
  readonly name: string;
  readonly namespace?: string;
}

/**
 * Services a host may stand for inside the cluster:
 *   orders-svc                               → orders-svc, own namespace
 *   orders-svc.shop / orders-svc.shop.svc…   → orders-svc in shop
 *   kafka-0.kafka[.shop[.svc…]] (StatefulSet) → kafka, in shop
 * A public domain (`api.example.com`) is none of them.
 */
const serviceCandidates = (
  host: string,
  { statefulSets, operated }: ServiceMap,
): readonly ServiceAddress[] => {
  const parts = host.split(".");
  if (parts.length === 1) return [{ name: host }];
  // A Service name has no dots, but an external one is matched as written.
  const isPod = /-\d+$/u.test(parts[0]);
  if (parts.length === 2) {
    return [
      { name: host },
      { name: parts[0], namespace: parts[1] },
      ...(isPod ? [{ name: parts[1] }] : []),
    ];
  }
  if (parts[2] === "svc") return [{ name: parts[0], namespace: parts[1] }];
  if (parts.length === 3 && isPod) {
    // `eu-1.orders.dev` is a website: no such pod behind Service `orders`.
    // What an operator creates is not in the manifests, but called after
    // the resource: `main-broker-0.main-kafka-brokers` of Kafka `main`.
    const [pod, name, namespace] = parts;
    const set = pod.replace(/-\d+$/u, "");
    const isKnown =
      set === name ||
      statefulSets?.has(set) === true ||
      [...(operated ?? [])].some((resource) =>
        [set, name].every(
          (n) => n === resource || n.startsWith(`${resource}-`),
        ),
      );
    return isKnown ? [{ name, namespace }] : [];
  }
  if (parts[3] === "svc") return [{ name: parts[1], namespace: parts[2] }];
  return [];
};

type StringMap = Readonly<Record<string, string>>;

/** `ConfigMap` / `Secret` contents by kind, namespace and name. */
export type ConfigSources = ReadonlyMap<string, StringMap>;

const configKey = (
  kind: string,
  namespace: string | undefined,
  name: string,
): string => `${kind}/${namespace ?? "default"}/${name}`;

const asObject = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" ? (value as Record<string, unknown>) : {};

const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(
    Object.entries(asObject(value)).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );

/** Secret values are only matched against Service names; they never
 *  reach the model or the output. */
export const collectConfigSources = (
  manifests: readonly ParsedManifest[],
): ConfigSources => {
  const sources = new Map<string, StringMap>();
  for (const { kind, metadata, raw } of manifests) {
    if (kind !== "ConfigMap" && kind !== "Secret") continue;
    const data = strings(raw.data);
    if (kind === "Secret") {
      for (const [key, value] of Object.entries(data)) {
        data[key] = Buffer.from(value, "base64").toString("utf8");
      }
      Object.assign(data, strings(raw.stringData));
    }
    sources.set(configKey(kind, metadata.namespace, metadata.name), data);
  }
  return sources;
};

const NO_SOURCES: ConfigSources = new Map();

/** `$(NAME)` in an `env` value, as the kubelet expands it: `$$` is a `$`,
 *  a name that is not known stays as written. */
const expandVars = (
  value: string,
  lookup: (name: string) => string | undefined,
): string =>
  value.replaceAll(/\$\$|\$\(([^)]*)\)/gu, (raw, name: string | undefined) =>
    name === undefined ? "$" : (lookup(name) ?? raw),
  );

/** `fieldRef`, for the fields a manifest gives. The name of a pod is only
 *  known when the manifest is the pod. */
const fieldValue = (
  manifest: ParsedManifest,
  ref: unknown,
): string | undefined => {
  const { fieldPath } = asObject(ref);
  if (fieldPath === "metadata.namespace") {
    return manifest.metadata.namespace ?? OWN_NAMESPACE;
  }
  if (fieldPath === "metadata.name" && manifest.kind === "Pod") {
    return manifest.metadata.name;
  }
  const match = /^metadata\.(labels|annotations)\['([^']*)'\]$/u.exec(
    typeof fieldPath === "string" ? fieldPath : "",
  );
  if (!match) return undefined;
  const { metadata } =
    manifest.kind === "Pod" ? manifest : getPodTemplate(manifest);
  return strings(asObject(metadata)[match[1]])[match[2]];
};

const getContainerEnvVars = (
  manifest: ParsedManifest,
  sources: ConfigSources,
  serviceMap: ServiceMap,
): ReadonlyArray<readonly [name: string, value: string]> => {
  const podSpec = getPodSpec(manifest);
  const containers = podSpec?.containers;
  if (!Array.isArray(containers)) return [];
  const source = (kind: string, ref: unknown): StringMap => {
    const { name } = asObject(ref);
    if (typeof name !== "string") return {};
    return (
      sources.get(configKey(kind, manifest.metadata.namespace, name)) ?? {}
    );
  };
  const serviceVar = (name: string): string | undefined =>
    podSpec?.enableServiceLinks === false
      ? undefined
      : resolveServiceVar(serviceMap, name, manifest.metadata.namespace);
  return containers.flatMap((container) => {
    const { env, envFrom } = asObject(container);
    // `env` wins over `envFrom` on the same name, as in Kubernetes.
    // `undefined`: the value is not in the manifests.
    const vars = new Map<string, string | undefined>();
    for (const item of Array.isArray(envFrom) ? envFrom : []) {
      const { prefix, configMapRef, secretRef } = asObject(item);
      const values = {
        ...source("ConfigMap", configMapRef),
        ...source("Secret", secretRef),
      };
      for (const [key, value] of Object.entries(values)) {
        vars.set(`${typeof prefix === "string" ? prefix : ""}${key}`, value);
      }
    }
    for (const item of Array.isArray(env) ? env : []) {
      const { name, value, valueFrom } = asObject(item);
      if (typeof name !== "string") continue;
      const { configMapKeyRef, secretKeyRef, fieldRef } = asObject(valueFrom);
      const { key } = asObject(configMapKeyRef ?? secretKeyRef);
      const referenced =
        typeof key === "string"
          ? (source("ConfigMap", configMapKeyRef)[key] ??
            source("Secret", secretKeyRef)[key])
          : fieldValue(manifest, fieldRef);
      vars.set(
        name,
        // Variables further down the list are not known yet.
        typeof value === "string"
          ? expandVars(value, (n) =>
              vars.has(n) ? vars.get(n) : serviceVar(n),
            )
          : referenced,
      );
    }
    return [...vars].map(([name, value]) => [name, value ?? ""] as const);
  });
};

/** Elements one env value leads to, seen from a workload in `from`. */
const resolveEnvValueTargets = (
  name: string,
  value: string,
  serviceMap: ServiceMap,
  from: string | undefined,
): readonly string[] => [
  ...new Set(
    hostsInEnvVar(name, value)
      .flatMap((host) => serviceCandidates(host, serviceMap))
      .flatMap((service) =>
        resolveService(
          serviceMap,
          service.name,
          service.namespace === OWN_NAMESPACE ? undefined : service.namespace,
          from,
        ),
      ),
  ),
];

const makeRelation = (to: string): Relation =>
  Object.freeze({
    to,
    tags: Object.freeze([]),
  });

/**
 * Build relations array для одного workload'а.
 *
 * @param sourceElementName — derived Element name этого workload'а
 *        (используется для self-relation filtering).
 */
export const buildRelationsFor = (
  manifest: ParsedManifest,
  sourceElementName: string,
  serviceMap: ServiceMap,
  annotationKeys: ResolvedAnnotationKeys,
  sources: ConfigSources = NO_SOURCES,
): readonly Relation[] => {
  const annotations = manifest.metadata.annotations;
  const explicit = annotations[annotationKeys.dependsOn];
  if (explicit && explicit.trim().length > 0) {
    // Explicit override — authoritative, env-vars НЕ парсим.
    const targets = parseCsvTags(explicit).filter(
      (t) => t !== sourceElementName,
    );
    return Object.freeze([...new Set(targets)].map((t) => makeRelation(t)));
  }

  // Env-var heuristic
  const targets = new Set<string>();
  for (const [name, value] of getContainerEnvVars(
    manifest,
    sources,
    serviceMap,
  )) {
    for (const target of resolveEnvValueTargets(
      name,
      value,
      serviceMap,
      manifest.metadata.namespace,
    )) {
      if (target !== sourceElementName) targets.add(target);
    }
  }
  return Object.freeze([...targets].map((t) => makeRelation(t)));
};
