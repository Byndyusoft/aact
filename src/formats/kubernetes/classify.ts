import { asList, asMap, asString, isMap } from "./kustomize/json";
import { operatorOf } from "./operators";
import type { ParsedManifest } from "./types";

/**
 * Classify k8s resource kind → categories used by `toModel`.
 *
 * **Workload** — runtime workload, маппится в C4 Element { kind:
 * Container / ContainerDb / ContainerQueue } (image-heuristic выбирает):
 *   - Deployment / StatefulSet / DaemonSet / Job / CronJob / Pod
 *   - любой другой ресурс с pod template в `spec.template` (Argo
 *     `Rollout`, Knative `Service`, …)
 *   - база или очередь под управлением оператора, см. `operators.ts`
 *
 * **Service** — discovery-layer abstraction; не Element сам по себе,
 * но даёт name routing для relations.
 *
 * **Other** — ConfigMap / Secret / PVC / NetworkPolicy / Ingress / HPA /
 * прочие CRD.
 *
 * `ReplicaSet` исключён намеренно — это subordinate-resource Deployment'а,
 * не authoring concept. Если попался standalone — silent ignore.
 */

export type ResourceCategory = "workload" | "service" | "namespace" | "other";

const WORKLOAD_KINDS: ReadonlySet<string> = new Set([
  "Deployment",
  "StatefulSet",
  "DaemonSet",
  "Job",
  "CronJob",
  "Pod",
]);

/** A custom resource that runs containers from a pod template. */
const hasPodTemplate = ({ kind, spec }: ParsedManifest): boolean =>
  kind !== "ReplicaSet" &&
  Array.isArray(asMap(asMap(spec?.template).spec).containers);

export const classify = (manifest: ParsedManifest): ResourceCategory => {
  if (WORKLOAD_KINDS.has(manifest.kind)) return "workload";
  if (hasPodTemplate(manifest) || operatorOf(manifest)) return "workload";
  if (manifest.kind === "Service") return "service";
  if (manifest.kind === "Namespace") return "namespace";
  return "other";
};

/** The pod template: labels and annotations of the pods, and their spec. */
const getPodTemplate = ({
  kind,
  spec,
}: ParsedManifest): Record<string, unknown> =>
  asMap(
    kind === "CronJob"
      ? asMap(asMap(spec?.jobTemplate).spec).template
      : spec?.template,
  );

/**
 * Pod-spec lookup helper — workload kinds хранят podSpec в разных
 * местах:
 *   Deployment / StatefulSet / DaemonSet → spec.template.spec
 *   Job → spec.template.spec
 *   CronJob → spec.jobTemplate.spec.template.spec
 *   Pod → spec
 *
 * Возвращает `undefined` для unknown kinds или malformed manifests.
 */
export const getPodSpec = (
  manifest: ParsedManifest,
): Record<string, unknown> | undefined => {
  const spec = manifest.spec;
  if (!spec) return undefined;
  if (manifest.kind === "Pod") return spec;
  if (manifest.kind === "CronJob") {
    const jobTemplate = (
      spec.jobTemplate as Record<string, unknown> | undefined
    )?.spec as Record<string, unknown> | undefined;
    const template = jobTemplate?.template as
      | Record<string, unknown>
      | undefined;
    return template?.spec as Record<string, unknown> | undefined;
  }
  const template = spec.template as Record<string, unknown> | undefined;
  return template?.spec as Record<string, unknown> | undefined;
};

const DEFAULT_CONTAINER = "kubectl.kubernetes.io/default-container";

/**
 * The container a workload is about, the others being sidecars: the one
 * its author marked as default for `kubectl`, the one named like the
 * workload, or the first.
 *
 * `initContainers` игнорируем — это lifecycle hooks, не steady-state
 * workload identity.
 */
export const getPrimaryContainer = (
  manifest: ParsedManifest,
): Record<string, unknown> | undefined => {
  const containers = asList(getPodSpec(manifest)?.containers);
  const named = (name: string | undefined) =>
    name ? containers.find((c) => asMap(c).name === name) : undefined;
  const annotations =
    manifest.kind === "Pod"
      ? manifest.metadata.annotations
      : asMap(asMap(getPodTemplate(manifest).metadata).annotations);
  const primary =
    named(asString(annotations[DEFAULT_CONTAINER])) ??
    named(manifest.metadata.name) ??
    containers.at(0);
  return isMap(primary) ? primary : undefined;
};
