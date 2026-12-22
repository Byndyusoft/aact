import type { SourceLocation } from "../../../model";
import type { ParsedManifest } from "../types";
import type { JsonMap } from "./json";
import { asMap, asString, cloneJson } from "./json";

export interface ResourceId {
  readonly name: string;
  readonly namespace: string;
}

/** A manifest on its way through a kustomization. */
export interface Resource {
  readonly filePath: string;
  readonly docIndex: number;
  readonly sourceLocation?: SourceLocation;
  /** This build's own copy. */
  raw: JsonMap;
  /** What it was called before `namePrefix` / `nameSuffix` and
   *  `namespace`: patches and generators of outer kustomizations may
   *  still use that. */
  formerIds: readonly ResourceId[];
}

export const toResource = (manifest: ParsedManifest): Resource => ({
  filePath: manifest.filePath,
  docIndex: manifest.docIndex,
  ...(manifest.sourceLocation
    ? { sourceLocation: manifest.sourceLocation }
    : {}),
  raw: cloneJson(manifest.raw),
  formerIds: [],
});

export const metadataOf = (raw: JsonMap): JsonMap => asMap(raw.metadata);

export const nameOf = (raw: JsonMap): string =>
  asString(metadataOf(raw).name) ?? "";

/** `apps/v1` → `["apps", "v1"]`, `v1` → `["", "v1"]`. */
export const groupVersionOf = (raw: JsonMap): readonly [string, string] => {
  const parts = String(raw.apiVersion).split("/");
  return parts.length === 1 ? ["", parts[0]] : [parts[0], parts[1]];
};

const BUILTIN_GROUPS: ReadonlySet<string> = new Set([
  "",
  "apps",
  "autoscaling",
  "batch",
  "extensions",
  "policy",
]);

/** Part of Kubernetes itself, as opposed to a custom resource. */
export const isBuiltin = (raw: JsonMap): boolean => {
  const [group] = groupVersionOf(raw);
  return BUILTIN_GROUPS.has(group) || group.endsWith(".k8s.io");
};

export const idOf = (raw: JsonMap): ResourceId => ({
  name: nameOf(raw),
  namespace: asString(metadataOf(raw).namespace) ?? "default",
});

export const idsOf = (resource: Resource): readonly ResourceId[] => [
  idOf(resource.raw),
  ...resource.formerIds,
];

/** Change name or namespace; the resource still answers to the old one. */
export const setMetadata = (
  resource: Resource,
  change: { readonly name?: string; readonly namespace?: string },
): void => {
  const previous = idOf(resource.raw);
  resource.formerIds = [previous, ...resource.formerIds];
  resource.raw.metadata = { ...metadataOf(resource.raw), ...change };
};

/** The resource `raw` names: same kind, name and — if given — namespace. */
export const findResource = (
  resources: readonly Resource[],
  raw: JsonMap,
): Resource | undefined => {
  const { name, namespace } = idOf(raw);
  const candidates = resources.filter(
    (r) => r.raw.kind === raw.kind && idsOf(r).some((id) => id.name === name),
  );
  return (
    candidates.find((r) =>
      idsOf(r).some((id) => id.name === name && id.namespace === namespace),
    ) ??
    (metadataOf(raw).namespace === undefined ? candidates.at(0) : undefined)
  );
};
