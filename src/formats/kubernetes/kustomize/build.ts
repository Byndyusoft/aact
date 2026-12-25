import { promises as fs } from "node:fs";

import path from "pathe";
import { parseAllDocuments, parseDocument } from "yaml";

import type { ModelIssue } from "../../../model";
import {
  assertYamlParsed,
  documentToPlain,
  YAML_PARSE_OPTIONS,
} from "../../_shared/yamlSourceMap";
import type { ParsedManifest } from "../types";
import type { JsonMap } from "./json";
import { asList, asMap, asString, isMap, stringMap } from "./json";
import { applyJsonPatch, PatchError } from "./jsonPatch";
import type { Resource } from "./resource";
import { findResource, idOf, nameOf, toResource } from "./resource";
import { matchesTarget } from "./selector";
import { applyStrategicMerge } from "./strategicMerge";
import {
  addAnnotations,
  applyLabelFields,
  renameAll,
  setImage,
  setNamespace,
  updateReferences,
} from "./transform";

/**
 * `kubectl kustomize` for the fields that change what ends up in the
 * model. The steps and their order are those of the reference
 * (`KustTarget.accumulateTarget`): resources, components, generators,
 * then the built-in transformers.
 *
 * One deliberate difference: generated ConfigMaps and Secrets get no
 * hash suffix. The references to them would get the same one, so the
 * relations do not change.
 */

/** File names Kustomize looks for, in its order. */
const KUSTOMIZATION_NAMES: readonly string[] = [
  "kustomization.yaml",
  "kustomization.yml",
  "Kustomization",
];

export const isKustomizationFile = (name: string): boolean =>
  KUSTOMIZATION_NAMES.includes(name);

/** Fields that run other programs or need the whole of Kustomize. */
const UNSUPPORTED_FIELDS: readonly string[] = [
  "configurations",
  "crds",
  "generators",
  "helmCharts",
  "helmChartInflationGenerator",
  "openapi",
  "replacements",
  "transformers",
  "vars",
];

const isRemoteRef = (ref: string): boolean =>
  /^(?:https?:\/\/|ssh:\/\/|git::|git@)/u.test(ref) ||
  // `github.com/org/repo`
  /^[\w-]+(?:\.[\w-]+)+\//u.test(ref);

export interface KustomizeHost {
  /** Manifests of a plain YAML file. */
  readonly readManifests: (file: string) => Promise<readonly ParsedManifest[]>;
  /** Every manifest under a directory without a kustomization. */
  readonly readDirectory: (
    directory: string,
  ) => Promise<readonly ParsedManifest[]>;
  /** False when an earlier, independent build already took `file`. */
  readonly claim: (file: string) => boolean;
  readonly issues: ModelIssue[];
}

export const findKustomization = async (
  directory: string,
): Promise<string | undefined> => {
  const names = new Set(await fs.readdir(directory));
  const found = KUSTOMIZATION_NAMES.find((name) => names.has(name));
  return found === undefined ? undefined : path.join(directory, found);
};

/** A base used twice on every level doubles the build with each of them. */
const MAX_RUNS = 5000;

class KustomizeBuild {
  /** Set when a resource was left to an earlier build: patches for it
   *  have nothing to apply to, which is not worth a warning. */
  private incomplete = false;

  private runs = 0;

  constructor(private readonly host: KustomizeHost) {}

  /** Build `file` on top of `resources` (empty unless a component). */
  async run(
    file: string,
    resources: Resource[],
    stack: readonly string[],
  ): Promise<void> {
    if (stack.includes(file)) {
      this.warn(
        "kustomize-cycle",
        `Kustomizations refer to each other: ${[...stack, file].join(" → ")}`,
      );
      return;
    }
    if (!this.host.claim(file)) {
      this.incomplete = true;
      return;
    }
    if (++this.runs > MAX_RUNS) {
      throw new Error(
        `Kustomize build of ${stack[0] ?? file} uses more than ${MAX_RUNS} kustomizations (at ${file}) — the same bases are probably included repeatedly.`,
      );
    }
    const spec = await readKustomization(file);
    const directory = path.dirname(file);
    const inner = [...stack, file];
    this.reportUnsupported(file, spec);

    for (const entry of new Set([
      ...asList(spec.resources),
      ...asList(spec.bases),
    ])) {
      if (typeof entry !== "string") continue;
      await this.accumulate(entry, file, resources, inner);
    }
    for (const entry of asList(spec.components)) {
      if (typeof entry !== "string") continue;
      await this.addComponent(entry, file, resources, inner);
    }
    for (const [kind, field] of [
      ["ConfigMap", spec.configMapGenerator],
      ["Secret", spec.secretGenerator],
    ] as const) {
      for (const entry of asList(field)) {
        await this.generate(kind, asMap(entry), file, resources);
      }
    }
    await this.transform(spec, file, directory, resources);
  }

  private async transform(
    spec: JsonMap,
    file: string,
    directory: string,
    resources: Resource[],
  ): Promise<void> {
    for (const entry of asList(spec.patchesStrategicMerge)) {
      if (typeof entry !== "string") continue;
      // Either a path or the patch itself.
      const inline = entry.includes("\n") || /^\s*\{/u.test(entry);
      const text = inline ? entry : await this.read(entry, directory, file);
      const source = inline ? undefined : path.resolve(directory, entry);
      if (text !== undefined)
        this.patch(text, undefined, file, resources, source);
    }
    await this.patchList(spec.patches, file, directory, resources);

    const namespace = asString(spec.namespace);
    if (namespace) setNamespace(resources, namespace);
    const prefix = asString(spec.namePrefix) ?? "";
    const suffix = asString(spec.nameSuffix) ?? "";
    if (prefix || suffix) {
      renameAll(resources, (name) => `${prefix}${name}${suffix}`);
    }
    updateReferences(resources);
    applyLabelFields(resources, spec.commonLabels, spec.labels);
    if (spec.commonAnnotations != null) {
      addAnnotations(resources, stringMap(spec.commonAnnotations));
    }
    await this.patchList(spec.patchesJson6902, file, directory, resources);
    for (const entry of asList(spec.images)) {
      if (setImage(resources, entry)) continue;
      this.warn(
        "kustomize-image-not-applied",
        `The images entry "${stringMap(entry).name}" in ${file} was not applied: its name is not a pattern aact can read.`,
      );
    }
  }

  private async accumulate(
    entry: string,
    from: string,
    resources: Resource[],
    stack: readonly string[],
  ): Promise<void> {
    if (isRemoteRef(entry)) {
      this.warn(
        "kustomize-remote-unsupported",
        `Remote kustomize resource "${entry}" in ${from} is not fetched. Vendor it locally or pre-render with kustomize.`,
      );
      return;
    }
    const target = path.resolve(path.dirname(from), entry);
    const kind = await kindOfPath(target);
    if (kind === undefined) {
      this.warn(
        "kustomize-resource-missing",
        `Kustomize resource not found: ${target} (referenced from ${from}).`,
      );
      return;
    }
    if (kind === "directory") {
      const nested = await findKustomization(target);
      if (nested) {
        // Built on its own, so that its transformers stay inside.
        const own: Resource[] = [];
        await this.run(nested, own, stack);
        resources.push(...own);
        return;
      }
      const manifests = await this.host.readDirectory(target);
      resources.push(...manifests.map((m) => toResource(m)));
      return;
    }
    if (isKustomizationFile(path.basename(target))) {
      const own: Resource[] = [];
      await this.run(target, own, stack);
      resources.push(...own);
      return;
    }
    if (!this.host.claim(target)) {
      this.incomplete = true;
      return;
    }
    const manifests = await this.host.readManifests(target);
    resources.push(...manifests.map((m) => toResource(m)));
  }

  /** A component works on everything accumulated so far. */
  private async addComponent(
    entry: string,
    from: string,
    resources: Resource[],
    stack: readonly string[],
  ): Promise<void> {
    if (isRemoteRef(entry)) {
      this.warn(
        "kustomize-remote-unsupported",
        `Remote kustomize component "${entry}" in ${from} is not fetched. Vendor it locally or pre-render with kustomize.`,
      );
      return;
    }
    const target = path.resolve(path.dirname(from), entry);
    const file =
      (await kindOfPath(target)) === "directory"
        ? await findKustomization(target)
        : undefined;
    if (file === undefined) {
      this.warn(
        "kustomize-resource-missing",
        `Kustomize component not found: ${target} (referenced from ${from}).`,
      );
      return;
    }
    await this.run(file, resources, stack);
  }

  private async generate(
    kind: "ConfigMap" | "Secret",
    entry: JsonMap,
    from: string,
    resources: Resource[],
  ): Promise<void> {
    const name = asString(entry.name);
    if (!name) return;
    const directory = path.dirname(from);
    const data: Record<string, string> = {};
    const env = asString(entry.env);
    for (const item of [...asList(entry.envs), ...(env ? [env] : [])]) {
      const text = await this.read(String(item), directory, from);
      Object.assign(data, parseEnvFile(text ?? ""));
    }
    for (const item of asList(entry.files)) {
      const [, key, source] = /^(?:([^=]+)=)?(.+)$/u.exec(String(item)) ?? [];
      if (!source) continue;
      const text = await this.read(source, directory, from);
      if (text !== undefined) data[key ?? path.basename(source)] = text;
    }
    for (const item of asList(entry.literals)) {
      const literal = String(item);
      const equals = literal.indexOf("=");
      if (equals === -1) continue;
      data[literal.slice(0, equals)] = unquote(literal.slice(equals + 1));
    }
    if (kind === "Secret") {
      for (const [key, value] of Object.entries(data)) {
        data[key] = Buffer.from(value).toString("base64");
      }
    }

    const namespace = asString(entry.namespace);
    const raw: JsonMap = {
      apiVersion: "v1",
      kind,
      metadata: { name, ...(namespace ? { namespace } : {}) },
      ...(kind === "Secret" ? { type: "Opaque" } : {}),
      data,
    };
    const behavior = asString(entry.behavior);
    const existing =
      behavior === "merge" || behavior === "replace"
        ? findResource(resources, raw)
        : undefined;
    if (existing) {
      const kept = behavior === "merge" ? asMap(existing.raw.data) : {};
      existing.raw = { ...existing.raw, data: { ...kept, ...data } };
      return;
    }
    resources.push({
      filePath: from,
      docIndex: 0,
      raw,
      formerIds: [],
    });
  }

  /** `patches:` and `patchesJson6902:` —
   *  `{ target, path | patch, options }`. */
  private async patchList(
    list: unknown,
    from: string,
    directory: string,
    resources: Resource[],
  ): Promise<void> {
    for (const item of asList(list)) {
      const { path: file, patch, target, options } = asMap(item);
      const text =
        asString(patch) ??
        (typeof file === "string"
          ? await this.read(file, directory, from)
          : undefined);
      const source =
        typeof patch !== "string" && typeof file === "string"
          ? path.resolve(directory, file)
          : undefined;
      if (text !== undefined)
        this.patch(text, target, from, resources, source, asMap(options));
    }
  }

  /** The text is a strategic merge patch, or a list of JSON operations.
   *  `source` is the file it was read from, unless written inline. */
  private patch(
    text: string,
    target: unknown,
    from: string,
    resources: Resource[],
    source?: string,
    options: JsonMap = {},
  ): void {
    const documents = parseAllDocuments(text, YAML_PARSE_OPTIONS);
    assertYamlParsed(
      documents,
      source ?? from,
      source === undefined
        ? "Kustomize patch (lines counted from its start)"
        : "Kustomize patch",
    );
    for (const document of documents) {
      const patch: unknown = documentToPlain(document);
      if (Array.isArray(patch)) {
        this.patchJson(patch, target, from, resources);
      } else if (isMap(patch)) {
        this.patchMerge(patch, target, from, resources, options);
      }
    }
  }

  private patchJson(
    patch: readonly unknown[],
    target: unknown,
    from: string,
    resources: readonly Resource[],
  ): void {
    for (const resource of resources) {
      if (target == null || !matchesTarget(resource, target)) continue;
      try {
        resource.raw = applyJsonPatch(resource.raw, patch);
      } catch (error) {
        if (!(error instanceof PatchError)) throw error;
        this.warn(
          "kustomize-patch-not-applied",
          `A JSON patch in ${from} does not fit ${describe(resource.raw)}: ${error.message}.`,
        );
      }
    }
  }

  private patchMerge(
    patch: JsonMap,
    target: unknown,
    from: string,
    resources: Resource[],
    { allowNameChange, allowKindChange }: JsonMap,
  ): void {
    const matched =
      target == null
        ? [findResource(resources, patch)].filter((r) => r !== undefined)
        : resources.filter((r) => matchesTarget(r, target));
    if (matched.length === 0 && target == null && !this.incomplete) {
      this.warn(
        "kustomize-patch-not-applied",
        `A patch in ${from} is for ${describe(patch)}, which is not among its resources.`,
      );
    }
    for (const resource of matched) {
      const { raw } = resource;
      const merged = applyStrategicMerge(raw, patch);
      if (merged === undefined) {
        resources.splice(resources.indexOf(resource), 1);
        continue;
      }
      // What the patch is called is how it finds its target, not a
      // change, unless the options say so. The namespace always stays.
      const { name, namespace } = asMap(raw.metadata);
      const metadata: JsonMap = { ...asMap(merged.metadata), namespace };
      if (namespace === undefined) delete metadata.namespace;
      if (allowNameChange !== true) metadata.name = name;
      const kind = allowKindChange === true ? merged.kind : raw.kind;
      resource.raw = { ...merged, apiVersion: raw.apiVersion, kind, metadata };
      if (allowNameChange === true) {
        resource.formerIds = [idOf(raw), ...resource.formerIds];
      }
    }
  }

  private async read(
    file: string,
    directory: string,
    from: string,
  ): Promise<string | undefined> {
    if (isRemoteRef(file)) {
      this.warn(
        "kustomize-remote-unsupported",
        `Remote file "${file}" in ${from} is not fetched. Vendor it locally or pre-render with kustomize.`,
      );
      return undefined;
    }
    const target = path.resolve(directory, file);
    try {
      return await fs.readFile(target, "utf8");
    } catch {
      this.warn(
        "kustomize-resource-missing",
        `Kustomize file not found: ${target} (referenced from ${from}).`,
      );
      return undefined;
    }
  }

  private reportUnsupported(file: string, spec: JsonMap): void {
    const used = UNSUPPORTED_FIELDS.filter((field) => field in spec);
    if (used.length === 0) return;
    this.warn(
      "kustomize-advanced-unsupported",
      `Kustomization at ${file} uses ${used.join(", ")}, which aact does not apply. For the exact result, run \`kubectl kustomize ${path.dirname(file)} > rendered.yaml\` and load that.`,
    );
  }

  private warn(code: string, message: string): void {
    this.host.issues.push({
      kind: "loader-warning",
      source: "kubernetes",
      code,
      message,
    });
  }
}

const describe = (raw: JsonMap): string =>
  `${String(raw.kind)} "${nameOf(raw)}"`;

const kindOfPath = async (
  target: string,
): Promise<"file" | "directory" | undefined> => {
  try {
    return (await fs.stat(target)).isDirectory() ? "directory" : "file";
  } catch {
    return undefined;
  }
};

const readKustomization = async (file: string): Promise<JsonMap> => {
  // Kustomize takes the last of two `patches:`, so there is one to read.
  const document = parseDocument(await fs.readFile(file, "utf8"), {
    ...YAML_PARSE_OPTIONS,
    uniqueKeys: false,
  });
  assertYamlParsed(document, file, "Kustomization");
  return asMap(documentToPlain(document));
};

const unquote = (value: string): string =>
  /^(?:"[\s\S]*"|'[\s\S]*')$/u.test(value) && value.length > 1
    ? value.slice(1, -1)
    : value;

/** `KEY=value` lines; the value is taken as is. */
const parseEnvFile = (text: string): Record<string, string> => {
  const data: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trimStart();
    const equals = trimmed.indexOf("=");
    if (trimmed.startsWith("#") || equals === -1) continue;
    data[trimmed.slice(0, equals)] = trimmed.slice(equals + 1);
  }
  return data;
};

/** The resources `kubectl kustomize` would print for `file`. */
export const buildKustomization = async (
  file: string,
  host: KustomizeHost,
): Promise<readonly Resource[]> => {
  const resources: Resource[] = [];
  await new KustomizeBuild(host).run(file, resources, []);
  return resources;
};
