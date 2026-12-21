import type { Relation } from "../../model";
import { hostsInEnvVar } from "../_shared/envRefs";
import { parseCsvTags } from "../_shared/tags";
import { getPodSpec } from "./classify";
import type { ServiceMap } from "./serviceMap";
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

/**
 * Service names a host may stand for inside the cluster:
 *   orders-svc                               → orders-svc
 *   orders-svc.shop / orders-svc.shop.svc…   → orders-svc
 *   kafka-0.kafka.shop.svc…  (StatefulSet)   → kafka
 * A public domain (`api.example.com`) is none of them.
 */
const serviceCandidates = (host: string): readonly string[] => {
  const parts = host.split(".");
  if (parts.length <= 2) return [host, parts[0]];
  if (parts[2] === "svc") return [parts[0]];
  if (parts[3] === "svc") return [parts[1]];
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

const getContainerEnvVars = (
  manifest: ParsedManifest,
  sources: ConfigSources,
): ReadonlyArray<readonly [name: string, value: string]> => {
  const containers = getPodSpec(manifest)?.containers;
  if (!Array.isArray(containers)) return [];
  const source = (kind: string, ref: unknown): StringMap => {
    const { name } = asObject(ref);
    if (typeof name !== "string") return {};
    return (
      sources.get(configKey(kind, manifest.metadata.namespace, name)) ?? {}
    );
  };
  return containers.flatMap((container) => {
    const { env, envFrom } = asObject(container);
    // `env` wins over `envFrom` on the same name, as in Kubernetes.
    const vars = new Map<string, string>();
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
      const { configMapKeyRef, secretKeyRef } = asObject(valueFrom);
      const { key } = asObject(configMapKeyRef ?? secretKeyRef);
      const referenced =
        typeof key === "string"
          ? (source("ConfigMap", configMapKeyRef)[key] ??
            source("Secret", secretKeyRef)[key])
          : undefined;
      vars.set(name, typeof value === "string" ? value : (referenced ?? ""));
    }
    return [...vars];
  });
};

/**
 * Resolve один env value → set of target element names через ServiceMap.
 * Один env var может разрешаться в несколько workload'ов если несколько
 * Service'ов имеют такое же name (теоретически возможно в разных ns —
 * сейчас flat lookup).
 */
const resolveEnvValueTargets = (
  name: string,
  value: string,
  serviceMap: ServiceMap,
): readonly string[] => {
  const targets = new Set<string>();
  for (const candidate of hostsInEnvVar(name, value).flatMap((host) =>
    serviceCandidates(host),
  )) {
    const matched = serviceMap.byName.get(candidate);
    if (matched) {
      for (const target of matched) targets.add(target);
    }
  }
  return [...targets];
};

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
  for (const [name, value] of getContainerEnvVars(manifest, sources)) {
    for (const target of resolveEnvValueTargets(name, value, serviceMap)) {
      if (target !== sourceElementName) targets.add(target);
    }
  }
  return Object.freeze([...targets].map((t) => makeRelation(t)));
};
