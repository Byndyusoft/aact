import { classify } from "./classify";
import { operatorOf } from "./operators";
import type { ParsedManifest } from "./types";

/**
 * Service → workload mapping.
 *
 * K8s Service'ы — service discovery layer: они НЕ Element'ы C4 модели,
 * но "обозначают" workload (или группу workload'ов) по lookup'у DNS-name.
 * Чтобы построить Relation между workload A и workload B мы парсим env
 * vars A на ссылки `orders-svc` / `http://orders-svc:8080`, и через
 * этот mapping находим Element'ы которые они на самом деле адресуют.
 *
 * Один Service может match'ить нескольким workload'ам по selector
 * (Deployment + StatefulSet с одним label app=orders). Возвращаем list.
 *
 * Service.spec.selector — flat map (k8s legacy form). Modern Deployment
 * `spec.selector.matchLabels` это PER-DEPLOYMENT selector, отдельный
 * concept — не путаем.
 *
 * Workload labels lookup priority:
 *   1. spec.template.metadata.labels (что Service реально matches)
 *   2. metadata.labels (legacy fallback)
 *
 * Selector с `matchLabels` / `matchExpressions` (новая API form) тоже
 * support'ится, но опасно reaching deep — MVP читает только `selector`.
 * Если кому-то нужен matchExpressions — Phase 3.
 */

export interface ServiceMap {
  /**
   * Service (`serviceKey`) → array of workload element names which
   * this Service exposes. Множественность — если selector матчит
   * несколько workloads.
   */
  readonly byName: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Every Service in the manifests (`serviceKey`), also one that leads
   *  to no workload here. */
  readonly declared?: ReadonlySet<string>;
  /** Names of StatefulSets (of any API), whose pods have addresses of their own. */
  readonly statefulSets?: ReadonlySet<string>;
  /** Names of databases and queues run by operators. */
  readonly operated?: ReadonlySet<string>;
  /** `ORDERS_SERVICE_HOST`, `ORDERS_PORT` and the like, which the kubelet
   *  sets for Service `orders`. The host is an address in the cluster;
   *  here it is the name of the Service. */
  readonly variables?: ReadonlyMap<string, readonly ServiceVariable[]>;
}

interface ServiceVariable {
  readonly namespace: string | undefined;
  readonly value: string;
}

/** `sentry.io` is a website, not Service `sentry` in namespace `io`,
 *  unless the manifests say so. */
const PUBLIC_ZONES: ReadonlySet<string> = new Set(
  "ai biz ca cn co com de edu eu fr gov info io jp me net org ru uk us".split(
    " ",
  ),
);

/** `namespace/name`, or the bare name when the manifest gives none. */
export const serviceKey = (
  name: string,
  namespace: string | undefined,
): string => (namespace === undefined ? name : `${namespace}/${name}`);

const keysByShortName = new WeakMap<
  ServiceMap["byName"],
  ReadonlyMap<string, readonly string[]>
>();

const keysOf = (
  byName: ServiceMap["byName"],
  name: string,
): readonly string[] => {
  let index = keysByShortName.get(byName);
  if (!index) {
    const built = new Map<string, string[]>();
    for (const key of byName.keys()) {
      const short = key.slice(key.indexOf("/") + 1);
      built.set(short, [...(built.get(short) ?? []), key]);
    }
    index = built;
    keysByShortName.set(byName, index);
  }
  return index.get(name) ?? [];
};

/**
 * Workloads behind Service `name` as seen from a workload in `from`. A
 * name without a namespace means the caller's own. A manifest that omits
 * its namespace may be deployed into any, so it is the next guess; then
 * the only Service of that name, wherever it is.
 */
export const resolveService = (
  { byName, declared }: ServiceMap,
  name: string,
  namespace: string | undefined,
  from: string | undefined,
): readonly string[] => {
  const key = serviceKey(name, namespace ?? from);
  const exact = byName.get(key);
  if (exact) return exact;
  // It is there, but what it leads to is outside the manifests.
  if (declared?.has(key)) return [];
  if (namespace !== undefined && PUBLIC_ZONES.has(namespace)) return [];
  const anywhere = byName.get(name);
  if (anywhere) return anywhere;
  const keys = namespace === undefined ? keysOf(byName, name) : [];
  return keys.length === 1 ? (byName.get(keys[0]) ?? []) : [];
};

/** The value of `ORDERS_SERVICE_HOST` in a pod of namespace `from`. */
export const resolveServiceVar = (
  { variables }: ServiceMap,
  name: string,
  from: string | undefined,
): string | undefined => {
  const known = variables?.get(name) ?? [];
  const found =
    known.find(({ namespace }) => namespace === from) ??
    known.find(
      ({ namespace }) => from === undefined || namespace === undefined,
    );
  return found?.value;
};

/** The variables of `pkg/kubelet/envvars` in Kubernetes. */
const serviceVariables = (
  services: readonly ParsedManifest[],
): ServiceMap["variables"] => {
  const variables = new Map<string, ServiceVariable[]>();
  const variableName = (text: string): string =>
    text.toUpperCase().replaceAll("-", "_");
  for (const { spec, metadata } of services) {
    // Neither has an address of its own.
    if (spec?.type === "ExternalName" || spec?.clusterIP === "None") continue;
    const { name, namespace } = metadata;
    const prefix = variableName(name);
    const add = (key: string, value: string): void => {
      const known = variables.get(prefix + key) ?? [];
      variables.set(prefix + key, [...known, { namespace, value }]);
    };
    add("_SERVICE_HOST", name);
    const ports = Array.isArray(spec?.ports) ? (spec.ports as unknown[]) : [];
    for (const [index, item] of ports.entries()) {
      const { port, name: portName, protocol } = asPort(item);
      if (typeof port !== "number") continue;
      const scheme = typeof protocol === "string" ? protocol : "TCP";
      const url = `${scheme.toLowerCase()}://${name}:${port}`;
      if (index === 0) {
        add("_SERVICE_PORT", String(port));
        add("_PORT", url);
      }
      if (typeof portName === "string" && portName !== "") {
        add(`_SERVICE_PORT_${variableName(portName)}`, String(port));
      }
      const link = `_PORT_${port}_${scheme.toUpperCase()}`;
      add(link, url);
      add(`${link}_PROTO`, scheme.toLowerCase());
      add(`${link}_PORT`, String(port));
      add(`${link}_ADDR`, name);
    }
  }
  return variables;
};

const asPort = (
  item: unknown,
): { port?: unknown; name?: unknown; protocol?: unknown } =>
  item && typeof item === "object" ? item : {};

const mayShareNamespace = (a: ParsedManifest, b: ParsedManifest): boolean =>
  a.metadata.namespace === undefined ||
  b.metadata.namespace === undefined ||
  a.metadata.namespace === b.metadata.namespace;

const getServiceSelector = (
  service: ParsedManifest,
): Readonly<Record<string, string>> | undefined => {
  const spec = service.spec;
  if (!spec) return undefined;
  const selector = spec.selector;
  if (!selector || typeof selector !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(selector as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length === 0 ? undefined : out;
};

const getWorkloadLabels = (
  workload: ParsedManifest,
): Readonly<Record<string, string>> => {
  const spec = workload.spec;
  if (!spec) return {};
  // K8s workloads carry pod-template labels at spec.template.metadata.labels.
  // CronJob nests deeper — spec.jobTemplate.spec.template.metadata.labels.
  let template = spec.template as Record<string, unknown> | undefined;
  if (workload.kind === "CronJob") {
    const jobTemplate = (
      spec.jobTemplate as Record<string, unknown> | undefined
    )?.spec as Record<string, unknown> | undefined;
    template = jobTemplate?.template as Record<string, unknown> | undefined;
  }
  if (workload.kind === "Pod") {
    return workload.metadata.labels;
  }
  const tplMeta = template?.metadata as Record<string, unknown> | undefined;
  const labels = tplMeta?.labels;
  if (!labels || typeof labels !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(labels as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
};

const matchesSelector = (
  workloadLabels: Readonly<Record<string, string>>,
  selector: Readonly<Record<string, string>>,
): boolean => {
  for (const [k, v] of Object.entries(selector)) {
    if (workloadLabels[k] !== v) return false;
  }
  // Empty selector НЕ матчит всё (это безопаснее — k8s spec говорит
  // что Service без selector никого не cover'ит вообще).
  return Object.keys(selector).length > 0;
};

/**
 * Build Service → workload-names index. Используется в `relations.ts`
 * для разрешения env-var ссылок (`ORDERS_SVC_HOST=orders-svc` →
 * relation в workload который orders-svc exposes).
 *
 * Workload index — `workloadElementNames` это пара (manifest, derived
 * element name) — мы хотим element-name, потому что aact.element
 * annotation мог переименовать.
 */
export const buildServiceMap = (
  manifests: readonly ParsedManifest[],
  workloadElementNames: ReadonlyMap<ParsedManifest, string>,
): ServiceMap => {
  const byName = new Map<string, readonly string[]>();
  const services = manifests.filter((m) => classify(m) === "service");
  const workloads = manifests.filter((m) => classify(m) === "workload");

  for (const service of services) {
    const selector = getServiceSelector(service);
    if (!selector) continue;
    const matched: string[] = [];
    for (const wl of workloads) {
      const elName = workloadElementNames.get(wl);
      if (elName === undefined) continue; // skipped workload
      if (
        mayShareNamespace(service, wl) &&
        matchesSelector(getWorkloadLabels(wl), selector)
      ) {
        matched.push(elName);
      }
    }
    if (matched.length > 0) {
      const { name, namespace } = service.metadata;
      byName.set(serviceKey(name, namespace), Object.freeze(matched));
    }
  }

  // `ExternalName: db.data.svc.cluster.local` stands for another Service.
  const aliases = new Map<string, string>();
  for (const { spec, metadata } of services) {
    const target = spec?.type === "ExternalName" ? spec.externalName : "";
    const parts = typeof target === "string" ? target.split(".") : [];
    if (parts[2] !== "svc") continue;
    aliases.set(
      serviceKey(metadata.name, metadata.namespace),
      serviceKey(parts[0], parts[1]),
    );
  }
  for (const alias of aliases.keys()) {
    // It may stand for another alias; `seen` stops a circle of them.
    const seen = new Set<string>();
    let at: string | undefined = alias;
    while (at !== undefined && !byName.has(at) && !seen.has(at)) {
      seen.add(at);
      at = aliases.get(at);
    }
    const behind = at === undefined ? undefined : byName.get(at);
    if (behind) byName.set(alias, behind);
  }

  const declared = new Set(
    services.map((s) => serviceKey(s.metadata.name, s.metadata.namespace)),
  );
  const statefulSets = new Set(
    workloads
      .filter((w) => w.kind.endsWith("StatefulSet"))
      .map((w) => w.metadata.name),
  );
  const operated = new Set(
    workloads.filter((w) => operatorOf(w)).map((w) => w.metadata.name),
  );
  const variables = serviceVariables(services);
  return Object.freeze({
    byName,
    declared,
    statefulSets,
    operated,
    variables,
  });
};
