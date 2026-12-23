import path from "pathe";
import type { Document } from "yaml";

import type { ModelIssue } from "../../model";
import { findKeyPair, YamlParseError } from "../_shared/yamlSourceMap";
import { normalizeDependsOn } from "./dependsOn";
import type { EnvFileRef } from "./envFiles";
import { envFileRefs } from "./envFiles";
import { normalizeEnvironment, stringList } from "./environment";
import type { IncludedFile } from "./include";
import { loadComposeFile, pathKey } from "./include";
import { normalizeLabels } from "./labels";
import type { ParsedAiModel, ParsedService, ResolvedLabelKeys } from "./types";

/**
 * `extends:` — a service built on top of another one. Follows the
 * reference implementation (compose-go `ApplyExtends` / `ExtendService`):
 *
 *  - the base is looked up in the file that declares `extends`, or in
 *    `extends.file`, resolved against the declaring file's directory. A
 *    service that came in through `include:` is not reachable by name;
 *  - `labels`, `environment`, `depends_on`, `models` and `provider` merge key by key
 *    whichever form (list / mapping) either side uses; `links`,
 *    `env_file` and `profiles` are appended; other attributes
 *    are replaced; an attribute left empty keeps the base value;
 *  - `!reset` drops an attribute, `!override` replaces it whole.
 *
 * One deliberate difference: labels that identify a single service
 * (`aact.element`, `aact.label`, `aact.skip`) are not inherited.
 * Otherwise two services would claim one element name, and a template
 * hidden with `aact.skip` would hide everything built from it.
 *
 * Compose refuses to start on a missing base or a cycle. The loader
 * reports it and keeps the service's own attributes, like it does for a
 * broken `include:`.
 */

/** A declaration that contributed to a service: base first, own last. */
export interface ServiceLayer {
  readonly file: IncludedFile;
  readonly name: string;
}

export interface ResolvedService {
  readonly service: ParsedService;
  readonly layers: readonly ServiceLayer[];
}

/** Resolved services of each compose file, by service key. */
export type ResolvedServices = ReadonlyMap<
  IncludedFile,
  ReadonlyMap<string, ResolvedService>
>;

type TagLookup = (attribute: string, key?: string) => string | undefined;

const tagOf = (value: unknown): string | undefined =>
  value && typeof value === "object" && "tag" in value
    ? (value.tag as string | undefined)
    : undefined;

const isReset = (tag: string | undefined): boolean => tag === "!reset";

const mergeKeys = (
  base: readonly string[],
  own: readonly string[],
): readonly string[] => [...new Set([...base, ...own])];

const omitKeys = (
  map: Readonly<Record<string, string>>,
  drop: (key: string) => boolean,
): Record<string, string> =>
  Object.fromEntries(Object.entries(map).filter(([key]) => !drop(key)));

/** Ties `environment` and `env_file` to the file they are written in,
 *  before the service is merged with one from another file. */
const withOwnContext = (
  service: ParsedService,
  { variables, projectDir }: IncludedFile,
): ParsedService => ({
  ...service,
  ...(service.environment == null
    ? {}
    : { environment: normalizeEnvironment(service.environment, variables) }),
  ...(service.env_file == null
    ? {}
    : { env_file: envFileRefs(service.env_file, projectDir, variables) }),
});

const mergeServices = (
  base: ParsedService,
  own: ParsedService,
  tagLookup: TagLookup | undefined,
  ownOnlyLabels: ReadonlySet<string>,
): ParsedService => {
  const tags: TagLookup = (attribute, key) => tagLookup?.(attribute, key);
  const inherited: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(base)) {
    const tag = tags(key);
    if (!isReset(tag) && tag !== "!override") inherited[key] = value;
  }
  const declared: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(own)) {
    if (value != null && !isReset(tags(key))) declared[key] = value;
  }
  const from = inherited as ParsedService;
  const to = declared as ParsedService;

  const names = (attribute: "depends_on" | "models"): readonly string[] =>
    mergeKeys(
      normalizeDependsOn(from[attribute]),
      normalizeDependsOn(to[attribute]),
    ).filter((name) => !isReset(tags(attribute, name)));

  return {
    ...from,
    ...to,
    labels: omitKeys(
      {
        ...omitKeys(normalizeLabels(from.labels).map, (key) =>
          ownOnlyLabels.has(key),
        ),
        ...normalizeLabels(to.labels).map,
      },
      (key) => isReset(tags("labels", key)),
    ),
    depends_on: names("depends_on"),
    models: names("models"),
    environment: omitKeys(
      {
        ...normalizeEnvironment(from.environment),
        ...normalizeEnvironment(to.environment),
      },
      (key) => isReset(tags("environment", key)),
    ),
    env_file: [
      ...((from.env_file ?? []) as readonly EnvFileRef[]),
      ...((to.env_file ?? []) as readonly EnvFileRef[]),
    ],
    links: mergeKeys(stringList(from.links), stringList(to.links)),
    profiles: mergeKeys(stringList(from.profiles), stringList(to.profiles)),
    ...(from.provider && to.provider
      ? { provider: { ...from.provider, ...to.provider } }
      : {}),
    extends: undefined,
  };
};

interface ExtendsTarget {
  readonly service: string;
  readonly file?: string;
}

const parseExtends = (raw: unknown): ExtendsTarget | undefined => {
  if (typeof raw === "string") return { service: raw };
  if (!raw || typeof raw !== "object") return undefined;
  const { service, file } = raw as Record<string, unknown>;
  if (typeof service !== "string") return undefined;
  if (file == null) return { service };
  return typeof file === "string" ? { service, file } : undefined;
};

class ExtendsResolver {
  readonly issues: ModelIssue[] = [];
  readonly #ownOnlyLabels: ReadonlySet<string>;
  /** `undefined` — the file could not be read (already reported). */
  readonly #files = new Map<string, IncludedFile | undefined>();
  readonly #docs = new Map<IncludedFile, Document>();
  readonly #done = new Map<IncludedFile, Map<string, ResolvedService>>();

  constructor(files: readonly IncludedFile[], keys: ResolvedLabelKeys) {
    this.#ownOnlyLabels = new Set([keys.element, keys.label, keys.skip]);
    for (const file of files) this.#files.set(pathKey(file.file), file);
  }

  async resolve(
    file: IncludedFile,
    name: string,
    stack: readonly ServiceLayer[] = [],
  ): Promise<ResolvedService> {
    const byName = this.#done.get(file) ?? new Map<string, ResolvedService>();
    this.#done.set(file, byName);
    const known = byName.get(name);
    if (known) return known;

    const own = withOwnContext(file.parsed.services?.[name] ?? {}, file);
    const layer: ServiceLayer = { file, name };
    const base =
      own.extends == null
        ? undefined
        : await this.#base(own.extends, layer, [...stack, layer]);
    const tags = this.#tags(layer);
    const resolved: ResolvedService =
      base === undefined && tags === undefined
        ? { service: own, layers: [layer] }
        : {
            service: mergeServices(
              base?.service ?? {},
              own,
              tags,
              this.#ownOnlyLabels,
            ),
            layers: [...(base?.layers ?? []), layer],
          };
    byName.set(name, resolved);
    return resolved;
  }

  /**
   * `docker compose -f base.yaml -f override.yaml`: the service of an
   * override file on top of the same service from the files before it.
   */
  override(
    base: ResolvedService,
    own: ResolvedService,
    layer: ServiceLayer,
  ): ResolvedService {
    return {
      service: mergeServices(
        base.service,
        own.service,
        this.#tags(layer),
        new Set(),
      ),
      layers: [...base.layers, ...own.layers],
    };
  }

  async #base(
    raw: unknown,
    layer: ServiceLayer,
    stack: readonly ServiceLayer[],
  ): Promise<ResolvedService | undefined> {
    const target = parseExtends(raw);
    if (!target) {
      this.#warn(
        "extends-malformed",
        layer,
        `"extends" needs a service name, or { service, file }`,
      );
      return undefined;
    }
    const file =
      target.file === undefined
        ? layer.file
        : await this.#open(target.file, layer);
    if (!file) return undefined;

    if (file.parsed.services?.[target.service] === undefined) {
      this.#warn(
        "extends-service-not-found",
        layer,
        `extends "${target.service}", which is not declared in "${file.file}"`,
      );
      return undefined;
    }
    if (stack.some((s) => s.file === file && s.name === target.service)) {
      const cycle = [...stack.map((s) => s.name), target.service].join(" → ");
      this.#warn("extends-cycle", layer, `extends itself: ${cycle}`);
      return undefined;
    }
    return this.resolve(file, target.service, stack);
  }

  async #open(
    relative: string,
    layer: ServiceLayer,
  ): Promise<IncludedFile | undefined> {
    const absolute = path.resolve(path.dirname(layer.file.file), relative);
    const key = pathKey(absolute);
    if (!this.#files.has(key)) {
      try {
        this.#files.set(
          key,
          await loadComposeFile(absolute, {
            variables: layer.file.variables,
            directory: path.dirname(absolute),
          }),
        );
      } catch (error) {
        // Exists but does not parse — a tool error, same as `include:`.
        if (error instanceof YamlParseError) throw error;
        this.#files.set(key, undefined);
      }
    }
    const file = this.#files.get(key);
    if (!file) {
      this.#warn(
        "extends-read-error",
        layer,
        `extends a service from "${absolute}", which cannot be read`,
      );
    }
    return file;
  }

  /** `!reset` / `!override` on `services` / `models`, or on one of them. */
  tagAt(file: IncludedFile, ...keys: readonly string[]): string | undefined {
    return tagOf(this.#nodeAt(file)?.(...keys));
  }

  /** `!reset` / `!override` tags on a service's attributes and their keys. */
  #tags({ file, name }: ServiceLayer): TagLookup | undefined {
    const at = this.#nodeAt(file);
    return (
      at &&
      ((attribute, key) =>
        tagOf(
          at("services", name, attribute, ...(key === undefined ? [] : [key])),
        ))
    );
  }

  /** YAML nodes by path, for a file that has such tags at all. */
  #nodeAt(
    file: IncludedFile,
  ): ((...keys: readonly string[]) => unknown) | undefined {
    if (!/!(?:reset|override)\b/.test(file.source)) return undefined;
    const doc = this.#docs.get(file) ?? file.documentFactory();
    this.#docs.set(file, doc);
    return (...keys) => {
      let node: unknown = doc.contents;
      for (const key of keys) {
        node = findKeyPair(node as never, key, doc)?.value;
      }
      return node;
    };
  }

  #warn(code: string, layer: ServiceLayer, problem: string): void {
    this.issues.push({
      kind: "loader-warning",
      source: "compose",
      code,
      message: `Service "${layer.name}" ${problem}; base service skipped`,
      element: layer.name,
    });
  }
}

/**
 * Resolve `extends:` and `!reset` / `!override` in every service, then
 * lay the services of override files over the earlier ones. `files` come
 * back without the services and models an override removed
 * (`old: !reset null`, `services: !override`).
 */
export const resolveExtends = async (
  files: readonly IncludedFile[],
  labelKeys: ResolvedLabelKeys,
): Promise<{
  readonly files: readonly IncludedFile[];
  readonly services: ResolvedServices;
  readonly issues: readonly ModelIssue[];
}> => {
  const resolver = new ExtendsResolver(files, labelKeys);
  const resolved: {
    file: IncludedFile;
    own: Map<string, ResolvedService>;
    models: Map<string, ParsedAiModel>;
  }[] = [];
  const latest = new Map<string, ResolvedService>();
  for (const file of files) {
    const byName = new Map<string, ResolvedService>();
    const servicesTag = resolver.tagAt(file, "services");
    const modelsTag = resolver.tagAt(file, "models");
    // The files this one is laid over; none unless it is an override.
    const below = resolved.slice(file.overridesFrom ?? resolved.length);
    for (const { own, models } of below) {
      if (servicesTag !== undefined) {
        for (const name of own.keys()) latest.delete(name);
        own.clear();
      }
      if (modelsTag !== undefined) models.clear();
    }
    const declaredServices = isReset(servicesTag)
      ? []
      : Object.keys(file.parsed.services ?? {});
    for (const name of declaredServices) {
      const tag = resolver.tagAt(file, "services", name);
      if (isReset(tag)) {
        latest.delete(name);
        for (const { own } of resolved) own.delete(name);
        continue;
      }
      const own = await resolver.resolve(file, name);
      const base =
        file.isOverride && tag !== "!override" ? latest.get(name) : undefined;
      const service = base ? resolver.override(base, own, { file, name }) : own;
      byName.set(name, service);
      latest.set(name, service);
    }
    const ownModels = new Map<string, ParsedAiModel>();
    const declaredModels = isReset(modelsTag)
      ? []
      : Object.entries(file.parsed.models ?? {});
    for (const [name, model] of declaredModels) {
      if (isReset(resolver.tagAt(file, "models", name))) {
        for (const { models } of resolved) models.delete(name);
      } else ownModels.set(name, model);
    }
    resolved.push({ file, own: byName, models: ownModels });
  }
  const services = new Map<
    IncludedFile,
    ReadonlyMap<string, ResolvedService>
  >();
  for (const { file, own, models } of resolved) {
    const { parsed } = file;
    const kept = Object.entries(parsed.services ?? {}).filter(([name]) =>
      own.has(name),
    );
    const isWhole =
      kept.length === Object.keys(parsed.services ?? {}).length &&
      models.size === Object.keys(parsed.models ?? {}).length;
    services.set(
      isWhole
        ? file
        : {
            ...file,
            parsed: {
              ...parsed,
              services: Object.fromEntries(kept),
              models: Object.fromEntries(models),
            },
          },
      own,
    );
  }
  return { files: [...services.keys()], services, issues: resolver.issues };
};
