import path from "pathe";
import type { Document } from "yaml";

import type { ModelIssue } from "../../model";
import { findKeyPair, YamlParseError } from "../_shared/yamlSourceMap";
import { normalizeDependsOn } from "./dependsOn";
import type { EnvFileRef, Variables } from "./envFiles";
import { envFileRefs } from "./envFiles";
import { normalizeEnvironment, stringList } from "./environment";
import type { IncludedFile, ResolveIncludeResult } from "./include";
import { loadComposeFile, pathKey } from "./include";
import { normalizeLabels } from "./labels";
import type { ParsedAiModel, ParsedService, ResolvedLabelKeys } from "./types";

/**
 * `extends:` — a service built on top of another one. Follows the
 * reference implementation (compose-go `ApplyExtends` / `ExtendService`):
 *
 *  - the base is looked up in the file that declares `extends`, or in
 *    `extends.file`, resolved against the declaring file's project directory. A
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

/** A file included twice adds its parts twice: the later one counts. */
const lastOfEach = <T>(items: readonly T[]): readonly T[] =>
  [...new Set(items.toReversed())].toReversed();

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
    env_file: lastOfEach([
      ...((from.env_file ?? []) as readonly EnvFileRef[]),
      ...((to.env_file ?? []) as readonly EnvFileRef[]),
    ]),
    links: mergeKeys(stringList(from.links), stringList(to.links)),
    profiles: mergeKeys(stringList(from.profiles), stringList(to.profiles)),
    ...(from.provider && to.provider
      ? { provider: { ...from.provider, ...to.provider } }
      : {}),
    extends: undefined,
  };
};

/** Attributes of a `models:` entry over those of the same one below. */
const mergeModels = (
  base: ParsedAiModel | null,
  own: ParsedAiModel | null,
  tagLookup: (attribute: string) => string | undefined,
): ParsedAiModel | null => {
  if (!base) return own;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(own ?? {})) {
    if (isReset(tagLookup(key))) delete merged[key];
    else if (value != null) merged[key] = value;
  }
  return merged as unknown as ParsedAiModel;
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

interface OpenedFile {
  readonly file: IncludedFile | undefined;
  readonly variables: Variables;
}

const haveSameValues = (a: Variables, b: Variables): boolean =>
  a === b ||
  (a.size === b.size && [...a].every(([name, value]) => b.get(name) === value));

class ExtendsResolver {
  readonly issues: ModelIssue[] = [];
  readonly #reported = new Set<string>();
  readonly #ownOnlyLabels: ReadonlySet<string>;
  /** By path, once for each set of variables. No `file`: it could not be
   *  read (already reported). */
  readonly #files = new Map<string, OpenedFile[]>();
  readonly #docs = new Map<IncludedFile, Document>();
  readonly #done = new Map<IncludedFile, Map<string, ResolvedService>>();

  constructor(files: readonly IncludedFile[], keys: ResolvedLabelKeys) {
    this.#ownOnlyLabels = new Set([keys.element, keys.label, keys.skip]);
    for (const file of files) {
      // An extended file is read from its own directory, wherever the
      // project that includes it is.
      if (file.projectDir === path.dirname(file.file)) {
        this.#remember(file.file, { file, variables: file.variables });
      }
    }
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
      layers: lastOfEach([...base.layers, ...own.layers]),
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
    const absolute = path.resolve(layer.file.projectDir, relative);
    // The variables are those of the project that extends, also when the
    // file came in through `include` with others.
    const { variables } = layer.file;
    const opened = this.#files
      .get(pathKey(absolute))
      ?.find((known) => haveSameValues(known.variables, variables));
    let file = opened?.file;
    if (!opened) {
      try {
        file = await loadComposeFile(absolute, {
          variables,
          directory: path.dirname(absolute),
        });
      } catch (error) {
        // Exists but does not parse — a tool error, same as `include:`.
        if (error instanceof YamlParseError) throw error;
      }
      this.#remember(absolute, { file, variables });
    }
    if (!file) {
      this.#warn(
        "extends-read-error",
        layer,
        `extends a service from "${absolute}", which cannot be read`,
      );
    }
    return file;
  }

  #remember(absolute: string, opened: OpenedFile): void {
    const key = pathKey(absolute);
    this.#files.set(key, [...(this.#files.get(key) ?? []), opened]);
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
    const message = `Service "${layer.name}" ${problem}; base service skipped`;
    // A file read with other variables again has the same problems.
    if (this.#reported.has(message)) return;
    this.#reported.add(message);
    this.issues.push({
      kind: "loader-warning",
      source: "compose",
      code,
      message,
      element: layer.name,
    });
  }
}

/** Services and models of a file with what it includes, or of several. */
interface Layer {
  readonly services: ReadonlyMap<string, ResolvedService>;
  readonly models: ReadonlyMap<string, AiModelLayer>;
}

interface AiModelLayer {
  readonly file: IncludedFile;
  readonly model: ParsedAiModel | null;
}

/**
 * Merges the files the way `docker compose config` does:
 *  - what a file includes lies under its own declarations; of two
 *    `include` entries the first one wins. A tag on an attribute applies
 *    to what is under it, a tag on a whole service does not;
 *  - `-f` files, or the paths of one `include` entry, lie over each other
 *    in order, each with its includes. Here a tag on a service or on a
 *    whole section removes what the files before have under that name.
 */
class ProjectMerger {
  readonly #resolver: ExtendsResolver;
  readonly #layers = new Map<IncludedFile, Layer>();

  constructor(resolver: ExtendsResolver) {
    this.#resolver = resolver;
  }

  async project(files: readonly IncludedFile[]): Promise<Layer> {
    const services = new Map<string, ResolvedService>();
    const models = new Map<string, AiModelLayer>();
    for (const file of files) {
      const above = await this.#withIncludes(file);
      this.#clearTagged(services, file, "services");
      this.#clearTagged(models, file, "models");
      for (const [name, own] of above.services) {
        services.set(name, this.#over(services.get(name), own, file, name));
      }
      for (const [name, own] of above.models) {
        models.set(name, this.#modelOver(models.get(name), own, file, name));
      }
    }
    return { services, models };
  }

  async #withIncludes(file: IncludedFile): Promise<Layer> {
    const known = this.#layers.get(file);
    if (known) return known;
    const services = new Map<string, ResolvedService>();
    for (const name of this.#declared(file, "services")) {
      services.set(name, await this.#resolver.resolve(file, name));
    }
    const models = new Map<string, AiModelLayer>();
    for (const name of this.#declared(file, "models")) {
      models.set(name, { file, model: file.parsed.models![name] });
    }
    for (const entry of file.includes) {
      const included = await this.project(entry);
      for (const [name, base] of included.services) {
        const own = services.get(name);
        services.set(name, own ? this.#over(base, own, file, name) : base);
      }
      for (const [name, base] of included.models) {
        const own = models.get(name);
        models.set(name, own ? this.#modelOver(base, own, file, name) : base);
      }
    }
    const layer = { services, models };
    this.#layers.set(file, layer);
    return layer;
  }

  #over(
    base: ResolvedService | undefined,
    own: ResolvedService,
    file: IncludedFile,
    name: string,
  ): ResolvedService {
    if (base === undefined || base === own) return own;
    return this.#resolver.override(base, own, { file, name });
  }

  #modelOver(
    base: AiModelLayer | undefined,
    own: AiModelLayer,
    file: IncludedFile,
    name: string,
  ): AiModelLayer {
    if (base === undefined || base === own) return own;
    const model = mergeModels(base.model, own.model, (attribute) =>
      this.#resolver.tagAt(file, "models", name, attribute),
    );
    return { file: own.file, model };
  }

  #declared(file: IncludedFile, section: "services" | "models"): string[] {
    if (isReset(this.#resolver.tagAt(file, section))) return [];
    return Object.keys(file.parsed[section] ?? {}).filter(
      (name) => !isReset(this.#resolver.tagAt(file, section, name)),
    );
  }

  /** Drop from `below` what `file` resets or replaces whole. */
  #clearTagged(
    below: Map<string, unknown>,
    file: IncludedFile,
    section: "services" | "models",
  ): void {
    if (this.#resolver.tagAt(file, section) !== undefined) below.clear();
    for (const name of Object.keys(file.parsed[section] ?? {})) {
      if (this.#resolver.tagAt(file, section, name) !== undefined)
        below.delete(name);
    }
  }
}

/**
 * Resolve `extends:`, `include:`, override files and `!reset` /
 * `!override`. `files` come back with only the services and models that
 * are left, each in the file that has the last word on it.
 */
export const resolveExtends = async (
  { files, project }: Pick<ResolveIncludeResult, "files" | "project">,
  labelKeys: ResolvedLabelKeys,
): Promise<{
  readonly files: readonly IncludedFile[];
  readonly services: ResolvedServices;
  readonly issues: readonly ModelIssue[];
}> => {
  const resolver = new ExtendsResolver(files, labelKeys);
  const merged = await new ProjectMerger(resolver).project(project);
  const services = new Map<
    IncludedFile,
    ReadonlyMap<string, ResolvedService>
  >();
  for (const file of files) {
    const { parsed } = file;
    const own = new Map(
      Object.keys(parsed.services ?? {}).flatMap((name) => {
        const service = merged.services.get(name);
        return service?.layers.at(-1)?.file === file ? [[name, service]] : [];
      }),
    );
    const models = Object.keys(parsed.models ?? {}).flatMap((name) => {
      const last = merged.models.get(name);
      return last?.file === file ? [[name, last.model] as const] : [];
    });
    services.set(
      {
        ...file,
        parsed: {
          ...parsed,
          services: Object.fromEntries(
            [...own].map(([name, { service }]) => [name, service]),
          ),
          models: Object.fromEntries(models),
        },
      },
      own,
    );
  }
  return { files: [...services.keys()], services, issues: resolver.issues };
};
