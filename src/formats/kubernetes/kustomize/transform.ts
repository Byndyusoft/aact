import type { JsonMap } from "./json";
import { asList, asMap, asString, isMap, mapAt, stringMap } from "./json";
import type { Resource } from "./resource";
import { idOf, isBuiltin, setMetadata } from "./resource";

/** Built-in transformers of a kustomization that change names, labels
 *  and images. Each edits the resources in place. */

const CLUSTER_SCOPED: ReadonlySet<string> = new Set([
  "ClusterRole",
  "ClusterRoleBinding",
  "CustomResourceDefinition",
  "IngressClass",
  "PersistentVolume",
  "PriorityClass",
  "StorageClass",
]);

export const setNamespace = (
  resources: readonly Resource[],
  namespace: string,
): void => {
  for (const resource of resources) {
    const kind = String(resource.raw.kind);
    if (kind === "Namespace") setMetadata(resource, { name: namespace });
    else if (!CLUSTER_SCOPED.has(kind)) setMetadata(resource, { namespace });
  }
};

/** Every map below `node` stored under one of `keys`. */
const visitKeys = (
  node: unknown,
  keys: ReadonlySet<string>,
  visit: (value: JsonMap, key: string) => void,
): void => {
  if (Array.isArray(node)) {
    for (const item of node) visitKeys(item, keys, visit);
    return;
  }
  if (!isMap(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (keys.has(key)) {
      for (const item of Array.isArray(value)
        ? (value as unknown[])
        : [value]) {
        if (isMap(item)) visit(item, key);
      }
    }
    visitKeys(value, keys, visit);
  }
};

const CONFIG_REFERENCES: Readonly<Record<string, string>> = {
  configMapRef: "ConfigMap",
  configMapKeyRef: "ConfigMap",
  secretRef: "Secret",
  secretKeyRef: "Secret",
};
const CONFIG_REFERENCE_KEYS = new Set(Object.keys(CONFIG_REFERENCES));
const NEVER_RENAMED = new Set(["Namespace", "CustomResourceDefinition"]);

/** `namePrefix` / `nameSuffix`. */
export const renameAll = (
  resources: readonly Resource[],
  rename: (name: string) => string,
): void => {
  for (const resource of resources) {
    if (NEVER_RENAMED.has(String(resource.raw.kind))) continue;
    setMetadata(resource, { name: rename(idOf(resource.raw).name) });
  }
};

/** Point references to ConfigMaps and Secrets at their current names.
 *  Host names inside env values stay — Kustomize leaves them, too. */
export const updateReferences = (resources: readonly Resource[]): void => {
  const key = (kind: string, namespace: string, name: string): string =>
    `${kind}/${namespace}/${name}`;
  const current = new Map<string, string>();
  for (const { raw, formerIds } of resources) {
    const { namespace, name } = idOf(raw);
    for (const former of formerIds) {
      current.set(key(String(raw.kind), namespace, former.name), name);
    }
  }
  for (const { raw } of resources) {
    if (!isBuiltin(raw)) continue;
    const { namespace } = idOf(raw);
    visitKeys(raw.spec, CONFIG_REFERENCE_KEYS, (reference, field) => {
      const target = key(
        CONFIG_REFERENCES[field],
        namespace,
        String(reference.name),
      );
      reference.name = current.get(target) ?? reference.name;
    });
  }
};

/** Where a workload keeps the metadata of what it creates. A custom
 *  resource may have the same fields, but Kustomize does not know them. */
const templatePaths = (raw: JsonMap): readonly (readonly string[])[] => {
  if (!isBuiltin(raw)) return [];
  const paths =
    raw.kind === "CronJob"
      ? [
          ["spec", "jobTemplate"],
          ["spec", "jobTemplate", "spec", "template"],
        ]
      : [["spec", "template"]];
  return paths.filter((path) => mapAt(raw, path, false));
};

const addPairs = (
  raw: JsonMap,
  path: readonly string[],
  pairs: Readonly<Record<string, string>>,
  create = true,
): void => {
  const target = mapAt(raw, path, create);
  if (target) Object.assign(target, pairs);
};

export interface LabelScope {
  readonly selectors: boolean;
  readonly templates: boolean;
}

export const addLabels = (
  resources: readonly Resource[],
  pairs: Readonly<Record<string, string>>,
  scope: LabelScope,
): void => {
  for (const { raw } of resources) {
    addPairs(raw, ["metadata", "labels"], pairs);
    if (scope.templates || scope.selectors) {
      for (const path of templatePaths(raw)) {
        addPairs(raw, [...path, "metadata", "labels"], pairs);
      }
    }
    if (!scope.selectors || !isBuiltin(raw)) continue;
    if (raw.kind === "Service") {
      addPairs(raw, ["spec", "selector"], pairs);
    } else {
      addPairs(raw, ["spec", "selector", "matchLabels"], pairs, false);
    }
  }
};

export const addAnnotations = (
  resources: readonly Resource[],
  pairs: Readonly<Record<string, string>>,
): void => {
  for (const { raw } of resources) {
    for (const path of [[], ...templatePaths(raw)]) {
      addPairs(raw, [...path, "metadata", "annotations"], pairs);
    }
  }
};

/** `registry:5000/name:tag@digest` → name and the rest. */
const splitImage = (image: string): readonly [string, string] => {
  const at = image.indexOf("@");
  const end = at === -1 ? image.length : at;
  const colon = image.indexOf(":", image.lastIndexOf("/", end) + 1);
  const cut = colon === -1 || colon > end ? end : colon;
  return [image.slice(0, cut), image.slice(cut)];
};

const CONTAINER_LISTS = new Set(["containers", "initContainers"]);

/** Kustomize puts the name into a regular expression as it is; one that
 *  does not compile matches nothing. */
const imagePattern = (name: string): RegExp | undefined => {
  try {
    return new RegExp(
      `^${name}(:[a-zA-Z0-9_.{}-]*)?(@[a-zA-Z0-9]+([.+_-][a-zA-Z0-9]+)*:[a-zA-Z0-9_.{}-]*)?$`,
    );
  } catch {
    return undefined;
  }
};

/** One entry of `images:`. */
export const setImage = (
  resources: readonly Resource[],
  entry: unknown,
): void => {
  // `newTag: 1.27` without quotes is a number.
  const { name, newName, digest, newTag, tagSuffix } = stringMap(entry);
  const pattern = name ? imagePattern(name) : undefined;
  if (!pattern) return;
  for (const { raw } of resources) {
    visitKeys(raw.spec, CONTAINER_LISTS, (container) => {
      const image = asString(container.image) ?? "";
      if (!pattern.test(image)) return;
      const [current, version] = splitImage(image);
      let next = version;
      if (newTag || digest) {
        next = (newTag ? `:${newTag}` : "") + (digest ? `@${digest}` : "");
      } else if (tagSuffix) {
        next = `${version.split("@")[0] || ":"}${tagSuffix}`;
      }
      container.image = `${newName || current}${next}`;
    });
  }
};

export const applyLabelFields = (
  resources: readonly Resource[],
  commonLabels: unknown,
  labels: unknown,
): void => {
  for (const item of asList(labels)) {
    const { pairs, includeSelectors, includeTemplates } = asMap(item);
    addLabels(resources, stringMap(pairs), {
      selectors: includeSelectors === true,
      templates: includeTemplates === true,
    });
  }
  if (commonLabels != null) {
    addLabels(resources, stringMap(commonLabels), {
      selectors: true,
      templates: true,
    });
  }
};
