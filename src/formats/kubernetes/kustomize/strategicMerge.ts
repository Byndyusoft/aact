import type { JsonMap } from "./json";
import { asList, asMap, cloneJson, isMap } from "./json";
import { isBuiltin } from "./resource";

/**
 * Lists the Kubernetes API merges item by item, with the key that tells
 * items apart. Any other list is replaced whole.
 */
const MERGE_KEYS: Readonly<Record<string, readonly string[]>> = {
  containers: ["name"],
  initContainers: ["name"],
  ephemeralContainers: ["name"],
  env: ["name"],
  volumes: ["name"],
  imagePullSecrets: ["name"],
  volumeMounts: ["mountPath"],
  volumeDevices: ["devicePath"],
  hostAliases: ["ip"],
  // Containers / Services.
  ports: ["containerPort", "port"],
};

const DIRECTIVE = "$patch";

const itemKey = (
  list: string,
  item: unknown,
): readonly [string, unknown] | undefined => {
  if (!isMap(item)) return undefined;
  const key = MERGE_KEYS[list]?.find((k) => item[k] !== undefined);
  return key === undefined ? undefined : [key, item[key]];
};

const mergeList = (
  name: string,
  target: readonly unknown[],
  patch: readonly unknown[],
): unknown[] => {
  if (patch.some((item) => isMap(item) && item[DIRECTIVE] === "replace")) {
    return patch.filter((item) => !isMap(item) || !(DIRECTIVE in item));
  }
  const keyed = patch.map((item) => ({ item, key: itemKey(name, item) }));
  if (keyed.some(({ key }) => key === undefined)) return [...patch];

  const rest = [...target];
  const patched: unknown[] = [];
  for (const { item, key } of keyed) {
    const [field, value] = key!;
    const index = rest.findIndex((t) => isMap(t) && t[field] === value);
    const [current] = index === -1 ? [] : rest.splice(index, 1);
    if ((item as JsonMap)[DIRECTIVE] === "delete") continue;
    patched.push(mergeMap(asMap(current), item as JsonMap, true));
  }
  // Kustomize puts the items of the patch first, in the patch's order.
  return [...patched, ...rest];
};

const mergeMap = (
  target: JsonMap,
  patch: JsonMap,
  mergeLists: boolean,
): JsonMap => {
  const result = patch[DIRECTIVE] === "replace" ? {} : { ...target };
  for (const [key, value] of Object.entries(patch)) {
    if (key === DIRECTIVE) continue;
    const current = result[key];
    if (value === null || (isMap(value) && value[DIRECTIVE] === "delete")) {
      delete result[key];
    } else if (isMap(value)) {
      result[key] = mergeMap(isMap(current) ? current : {}, value, mergeLists);
    } else if (mergeLists && Array.isArray(value)) {
      result[key] = mergeList(key, asList(current), value);
    } else {
      result[key] = value;
    }
  }
  return result;
};

/**
 * Strategic merge patch. A custom resource has no schema that tells which
 * lists merge, so its lists are replaced. `undefined` when the patch
 * deletes the resource.
 */
export const applyStrategicMerge = (
  target: JsonMap,
  patch: JsonMap,
): JsonMap | undefined =>
  patch[DIRECTIVE] === "delete"
    ? undefined
    : mergeMap(target, cloneJson(patch), isBuiltin(target));
