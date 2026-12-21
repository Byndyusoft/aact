import path from "pathe";

import type { Element, Model, ModelIssue, Relation } from "../../model";
import { buildModel } from "../../model";
import { humanizeName } from "../_shared/humanize";
import {
  compileImageHeuristic,
  inferKindFromImage,
  matchesGlob,
  parseImage,
  technologyLabel,
} from "../_shared/imageHeuristic";
import { parseCsvTags } from "../_shared/tags";
import type { Document, OffsetTable } from "../_shared/yamlSourceMap";
import {
  findKeyPair,
  keyLocation,
  valueLocationFor,
} from "../_shared/yamlSourceMap";
import { normalizeDependsOn } from "./dependsOn";
import { buildHostIndex, environmentTargets, stringList } from "./environment";
import type { ResolvedServices, ServiceLayer } from "./extends";
import type { IncludedFile } from "./include";
import { normalizeLabels, resolveLabelKeys } from "./labels";
import { buildAiModelElement, buildAiModelRelation } from "./models";
import { resolveNamingTransform } from "./naming";
import { buildProviderElement } from "./providers";
import type {
  ComposeLoadOptions,
  ParsedAiModel,
  ParsedService,
  ResolvedOptions,
} from "./types";

/**
 * Merge список IncludedFile → один логический ParsedComposeFile.
 * Compose Spec: current-file ключи overridden included-file ключи на
 * коллизии. `resolveIncludes` уже отдаёт DFS post-order — entry file
 * последний — поэтому простой Object.assign по services / models
 * достаточен.
 */
const mergeFiles = (
  files: readonly IncludedFile[],
  resolved: ResolvedServices | undefined,
): {
  readonly services: Record<string, ParsedService>;
  readonly models: Record<string, ParsedAiModel>;
  readonly name?: string;
  readonly version?: string;
} => {
  const services: Record<string, ParsedService> = {};
  const models: Record<string, ParsedAiModel> = {};
  let name: string | undefined;
  let version: string | undefined;
  for (const file of files) {
    if (file.parsed.services) {
      for (const [k, v] of Object.entries(file.parsed.services))
        services[k] = resolved?.get(file)?.get(k)?.service ?? v;
    }
    if (file.parsed.models) {
      for (const [k, v] of Object.entries(file.parsed.models)) models[k] = v;
    }
    if (file.parsed.name !== undefined) name = file.parsed.name;
    if (file.parsed.version !== undefined) version = file.parsed.version;
  }
  return { services, models, name, version };
};

interface FileLookup {
  readonly tableByFile: ReadonlyMap<string, OffsetTable>;
  readonly docByFile: ReadonlyMap<string, Document>;
}

const buildFileLookup = (
  included: readonly IncludedFile[],
  resolved: ResolvedServices | undefined,
): FileLookup => {
  // Files only reachable through `extends.file` hold declarations too.
  const files = new Set(included);
  for (const byName of resolved?.values() ?? []) {
    for (const { layers } of byName.values()) {
      for (const layer of layers) files.add(layer.file);
    }
  }
  const tableByFile = new Map<string, OffsetTable>();
  const docByFile = new Map<string, Document>();
  for (const f of files) {
    tableByFile.set(f.file, Object.freeze({ source: f.source, file: f.file }));
    docByFile.set(f.file, f.documentFactory());
  }
  return { tableByFile, docByFile };
};

/**
 * Каждый service объявлен в каком-то included file (а не в логическом
 * merge'е). Найти владельца чтобы выставить точный sourceLocation.
 * При коллизии (service переопределён в more-current file) — возвращаем
 * последнее объявление (last-write-wins).
 */
const findServiceOrigin = (
  files: readonly IncludedFile[],
  serviceName: string,
): IncludedFile | undefined => {
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i];
    if (file.parsed.services && serviceName in file.parsed.services)
      return file;
  }
  return undefined;
};

const findModelOrigin = (
  files: readonly IncludedFile[],
  modelName: string,
): IncludedFile | undefined => {
  for (let i = files.length - 1; i >= 0; i--) {
    const file = files[i];
    if (file.parsed.models && modelName in file.parsed.models) return file;
  }
  return undefined;
};

const DEFAULT_PROVIDER_TAGS: readonly string[] = Object.freeze(["provider"]);
const DEFAULT_MODEL_TAGS: readonly string[] = Object.freeze(["ai", "model"]);
const DEFAULT_MODEL_RELATION_DESC = "uses AI model";

const resolveOptions = (
  user: ComposeLoadOptions | undefined,
): ResolvedOptions => {
  const labels = resolveLabelKeys(user?.labels);
  const imageHeuristic = compileImageHeuristic(user?.imageHeuristic);
  return Object.freeze({
    applyNaming: resolveNamingTransform(user?.naming),
    labels,
    imageHeuristic,
    skip: Object.freeze([...(user?.skip ?? [])]),
    profiles: user?.profiles,
    envRelations: user?.envRelations ?? true,
    providers: Object.freeze({
      defaultTags: Object.freeze([
        ...(user?.providers?.defaultTags ?? DEFAULT_PROVIDER_TAGS),
      ]),
    }),
    models: Object.freeze({
      defaultTags: Object.freeze([
        ...(user?.models?.defaultTags ?? DEFAULT_MODEL_TAGS),
      ]),
      relationDescription:
        user?.models?.relationDescription ?? DEFAULT_MODEL_RELATION_DESC,
    }),
  });
};

interface ToModelInput {
  readonly entryFile: string;
  readonly files: readonly IncludedFile[];
  /** `extends:` resolution; without it services are taken as declared. */
  readonly services?: ResolvedServices;
  readonly options: ComposeLoadOptions | undefined;
}

interface ToModelOutput {
  readonly model: Model;
  readonly issues: readonly ModelIssue[];
}

interface ServiceContext {
  readonly rawName: string;
  readonly service: ParsedService;
  readonly serviceLocation: ReturnType<typeof keyLocation>;
  /** Labels as written in the service itself, before `extends`. */
  readonly ownLabels: ParsedService["labels"];
  /** Declarations the service is made of, nearest first. */
  readonly declarations: readonly Declaration[];
}

interface Declaration {
  readonly table: OffsetTable;
  readonly doc: Document;
  readonly servicePair: ReturnType<typeof findKeyPair>;
}

const findDeclaration = (
  lookup: FileLookup,
  { file, name }: ServiceLayer,
): Declaration => {
  const table = lookup.tableByFile.get(file.file)!;
  const doc = lookup.docByFile.get(file.file)!;
  const servicesMap = findKeyPair(
    doc.contents as never,
    "services",
    doc,
  )?.value;
  return {
    table,
    doc,
    servicePair: findKeyPair(servicesMap as never, name, doc),
  };
};

const findServiceContext = (
  input: ToModelInput,
  lookup: FileLookup,
  rawName: string,
  service: ParsedService,
): ServiceContext => {
  const origin = findServiceOrigin(input.files, rawName);
  const layers = origin
    ? (input.services?.get(origin)?.get(rawName)?.layers ?? [
        { file: origin, name: rawName },
      ])
    : [];
  const declarations = layers
    .toReversed()
    .map((layer) => findDeclaration(lookup, layer));
  const own = declarations.at(0);
  return {
    rawName,
    service,
    ownLabels: origin?.parsed.services?.[rawName]?.labels,
    declarations,
    serviceLocation: own ? keyLocation(own.table, own.servicePair) : undefined,
  };
};

/** Where a dependency is written — in the service itself or in its base. */
const dependencyLocation = (
  declarations: readonly Declaration[],
  target: string,
): Relation["sourceLocation"] => {
  for (const { table, doc, servicePair } of declarations) {
    const node = findKeyPair(
      servicePair?.value as never,
      "depends_on",
      doc,
    )?.value;
    const location = valueLocationFor(table, node as never, target, doc);
    if (location) return location;
  }
  return undefined;
};

/** Where `environment` / `links` are written, nearest declaration first. */
const attributeLocation = (
  declarations: readonly Declaration[],
  attribute: string,
): Relation["sourceLocation"] => {
  for (const { table, doc, servicePair } of declarations) {
    const pair = findKeyPair(servicePair?.value as never, attribute, doc);
    if (pair) return keyLocation(table, pair);
  }
  return undefined;
};

const buildRelations = (
  ctx: ServiceContext,
  resolved: ResolvedOptions,
  names: ServiceNames,
): readonly Relation[] => {
  const dependsOnNames = normalizeDependsOn(ctx.service.depends_on);
  const relations: Relation[] = dependsOnNames.map((rawTo) => {
    // Apply naming transform к target тоже — иначе depends_on
    // `landing-app` указывает на element которого нет (потому что
    // мы зарегистрировали его как `landingApp`).
    const to = names.elements.get(rawTo) ?? resolved.applyNaming(rawTo);
    const relLocation = dependencyLocation(ctx.declarations, rawTo);
    return Object.freeze({
      to,
      description: "depends on",
      tags: Object.freeze([] as readonly string[]),
      ...(relLocation === undefined ? {} : { sourceLocation: relLocation }),
    } satisfies Relation);
  });
  if (resolved.envRelations) {
    const known = new Set([ctx.rawName, ...dependsOnNames]);
    for (const [target, attribute] of environmentTargets(
      ctx.service,
      names.hosts,
    )) {
      const to = names.elements.get(target);
      if (to === undefined || known.has(target)) continue;
      const sourceLocation = attributeLocation(ctx.declarations, attribute);
      relations.push(
        Object.freeze({
          to,
          tags: Object.freeze([] as readonly string[]),
          ...(sourceLocation === undefined ? {} : { sourceLocation }),
        }),
      );
    }
  }
  for (const modelRef of normalizeDependsOn(ctx.service.models)) {
    relations.push(
      buildAiModelRelation(resolved.applyNaming(modelRef), resolved),
    );
  }
  return Object.freeze(relations);
};

const buildServiceElement = (
  ctx: ServiceContext,
  resolved: ResolvedOptions,
  labelsMap: ReturnType<typeof normalizeLabels>,
  name: string,
  names: ServiceNames,
): Element => {
  const imageRaw =
    typeof ctx.service.image === "string" ? ctx.service.image : "";
  const parsedImg = parseImage(imageRaw);
  const inferredKind = inferKindFromImage(
    parsedImg.baseName,
    parsedImg.repo,
    resolved.imageHeuristic,
  );
  const overrideKind = labelsMap.map[resolved.labels.kind]?.trim();
  const kind = (
    overrideKind && overrideKind.length > 0 ? overrideKind : inferredKind
  ) as Element["kind"];
  // A present-but-empty label means "no technology", as in the Kubernetes
  // loader; only a missing one derives it from the image.
  const technologyKey = resolved.labels.technology;
  const technology =
    (Object.hasOwn(labelsMap.map, technologyKey)
      ? labelsMap.map[technologyKey].trim()
      : technologyLabel(parsedImg)) || undefined;
  const overrideLabel = labelsMap.map[resolved.labels.label]?.trim();
  const externalRaw = labelsMap.map[resolved.labels.external]?.trim();
  const external = externalRaw === "true" || externalRaw === "1";
  const descriptionLabel = labelsMap.map[resolved.labels.description] ?? "";
  const link = labelsMap.map[resolved.labels.link];
  const tags = parseCsvTags(labelsMap.map[resolved.labels.tags] ?? "");
  const relations = buildRelations(ctx, resolved, names);

  return Object.freeze({
    name,
    label:
      overrideLabel && overrideLabel.length > 0
        ? overrideLabel
        : humanizeName(name),
    kind,
    external,
    description: descriptionLabel,
    ...(technology ? { technology } : {}),
    tags: Object.freeze(tags),
    relations,
    ...(link && link.length > 0 ? { link } : {}),
    ...(ctx.serviceLocation === undefined
      ? {}
      : { sourceLocation: ctx.serviceLocation }),
  } satisfies Element);
};

interface ServiceProcessOutput {
  readonly element: Element | undefined;
  readonly issues: readonly ModelIssue[];
}

const isSkipped = (
  rawName: string,
  labelsMap: ReturnType<typeof normalizeLabels>,
  resolved: ResolvedOptions,
): boolean => {
  // Per-service label override beats config-level skip patterns.
  const skipLabel = labelsMap.map[resolved.labels.skip]?.trim().toLowerCase();
  if (skipLabel === "true" || skipLabel === "1") return true;
  for (const pattern of resolved.skip) {
    if (matchesGlob(rawName, pattern)) return true;
  }
  return false;
};

/** Element names of the services in the model, and the host names that
 *  lead to a service. Both are keyed by / give raw service keys. */
interface ServiceNames {
  readonly elements: ReadonlyMap<string, string>;
  readonly hosts: ReadonlyMap<string, string>;
}

/** `docker compose --profile`: a service without profiles always runs. */
const inProfiles = (
  service: ParsedService,
  profiles: readonly string[] | undefined,
): boolean => {
  if (profiles === undefined || profiles.includes("*")) return true;
  const own = stringList(service.profiles);
  return own.length === 0 || own.some((profile) => profiles.includes(profile));
};

const elementNameOf = (
  rawName: string,
  labelsMap: ReturnType<typeof normalizeLabels>,
  resolved: ResolvedOptions,
): string =>
  // Explicit element-name label OVERRIDES naming transform — оба
  // механизма decoupled: naming для массового convention'а, label
  // для одного-двух edge case'ов.
  labelsMap.map[resolved.labels.element]?.trim() ||
  resolved.applyNaming(rawName);

const collectServiceNames = (
  services: Readonly<Record<string, ParsedService>>,
  resolved: ResolvedOptions,
): ServiceNames => {
  const elements = new Map<string, string>();
  for (const [rawName, service] of Object.entries(services)) {
    const labels = normalizeLabels(service.labels);
    if (isSkipped(rawName, labels, resolved)) continue;
    elements.set(rawName, elementNameOf(rawName, labels, resolved));
  }
  return { elements, hosts: buildHostIndex(services) };
};

const processService = (
  ctx: ServiceContext,
  resolved: ResolvedOptions,
  names: ServiceNames,
): ServiceProcessOutput => {
  const issues: ModelIssue[] = [];
  const labelsMap = normalizeLabels(ctx.service.labels);
  for (const i of normalizeLabels(ctx.ownLabels).malformedIndices) {
    issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "malformed-label",
      message: `Service "${ctx.rawName}" label entry [${i}] is missing "=" and was skipped`,
      element: ctx.rawName,
    });
  }

  if (isSkipped(ctx.rawName, labelsMap, resolved)) {
    return { element: undefined, issues: Object.freeze(issues) };
  }

  const name = elementNameOf(ctx.rawName, labelsMap, resolved);

  if (ctx.service.provider) {
    const element = buildProviderElement(
      {
        name,
        label:
          labelsMap.map[resolved.labels.label]?.trim() || humanizeName(name),
        description: labelsMap.map[resolved.labels.description] ?? "",
        provider: ctx.service.provider,
        extraTags: parseCsvTags(labelsMap.map[resolved.labels.tags] ?? ""),
        link: labelsMap.map[resolved.labels.link],
        sourceLocation: ctx.serviceLocation,
      },
      resolved,
    );
    return { element, issues: Object.freeze(issues) };
  }

  const imageRaw =
    typeof ctx.service.image === "string" ? ctx.service.image : "";
  if (!imageRaw && !ctx.service.build) {
    issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "no-image-or-build",
      message: `Service "${name}" declares neither "image" nor "build" — defaulting to Container`,
      element: name,
    });
  }

  return {
    element: buildServiceElement(ctx, resolved, labelsMap, name, names),
    issues: Object.freeze(issues),
  };
};

const processModel = (
  files: readonly IncludedFile[],
  lookup: FileLookup,
  modelName: string,
  modelDef: ParsedAiModel,
  resolved: ResolvedOptions,
): Element => {
  const origin = findModelOrigin(files, modelName);
  const table = origin ? lookup.tableByFile.get(origin.file) : undefined;
  const doc = origin ? lookup.docByFile.get(origin.file) : undefined;
  const modelsMap = doc?.contents
    ? findKeyPair(doc.contents, "models", doc)?.value
    : undefined;
  const modelPair = modelsMap
    ? findKeyPair(modelsMap as never, modelName, doc)
    : undefined;
  const modelLocation =
    table && modelPair ? keyLocation(table, modelPair) : undefined;

  const transformedName = resolved.applyNaming(modelName);
  return buildAiModelElement(
    {
      name: transformedName,
      label: humanizeName(transformedName),
      parsed: modelDef,
      sourceLocation: modelLocation,
    },
    resolved,
  );
};

export const toModel = (input: ToModelInput): ToModelOutput => {
  const issues: ModelIssue[] = [];
  const resolved = resolveOptions(input.options);
  const merged = mergeFiles(input.files, input.services);
  const lookup = buildFileLookup(input.files, input.services);

  if (merged.version !== undefined) {
    issues.push({
      kind: "loader-warning",
      source: "compose",
      code: "version-obsolete",
      message: `Compose top-level "version" field is obsolete in Compose Spec and ignored`,
    });
  }

  const elements: Element[] = [];

  const services = Object.fromEntries(
    Object.entries(merged.services).filter(([, service]) =>
      inProfiles(service, resolved.profiles),
    ),
  );
  const names = collectServiceNames(services, resolved);
  for (const [rawName, rawService] of Object.entries(services)) {
    const ctx = findServiceContext(input, lookup, rawName, rawService);
    const result = processService(ctx, resolved, names);
    if (result.element) elements.push(result.element);
    issues.push(...result.issues);
  }

  for (const [modelName, modelDef] of Object.entries(merged.models ?? {})) {
    elements.push(
      processModel(input.files, lookup, modelName, modelDef, resolved),
    );
  }

  const workspaceName =
    merged.name ??
    path.basename(path.dirname(path.resolve(input.entryFile))) ??
    "compose";

  const built = buildModel({
    elements,
    boundaries: [],
    rootBoundaryNames: [],
    workspace: { name: workspaceName },
  });

  return {
    model: built.model,
    issues: Object.freeze([...issues, ...built.issues]),
  };
};
