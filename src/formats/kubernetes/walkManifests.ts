import { promises as fs } from "node:fs";

import path from "pathe";
import type { Document, Node } from "yaml";
import { CST, isMap, isScalar, isSeq, Lexer, parseAllDocuments } from "yaml";

import type { ModelIssue, SourceLocation } from "../../model";
import type { OffsetTable } from "../_shared/yamlSourceMap";
import {
  assertYamlParsed,
  findKeyPair,
  rangeToLocation,
  YAML_PARSE_OPTIONS,
} from "../_shared/yamlSourceMap";
import { resolveKustomization } from "./kustomize";
import type { ParsedManifest, ParsedMetadata } from "./types";

/**
 * Filesystem traversal + multi-doc YAML parsing для k8s manifests.
 *
 * Entry point — file ИЛИ directory:
 *  - Файл: parse as multi-doc YAML, каждый doc → `ParsedManifest`.
 *  - Директория: recursive walk по `*.yaml` / `*.yml`, skip скрытых
 *    папок (`.git`, `.helm` etc.) и `kustomization.yaml` (Phase C
 *    обрабатывает kustomize отдельно).
 *
 * Helm templates — fail-fast с понятной ошибкой. Helm — отдельная
 * история (Phase 3), user должен сначала `helm template` сам. A file
 * counts as a template only when `{{` sits where YAML sees structure
 * (see `looksLikeHelmTemplate`); `{{` inside string values of rendered
 * manifests (PrometheusRule annotations, Argo parameters, ConfigMap Go
 * templates) is plain data.
 *
 * YAML syntax errors throw `YamlParseError` (exit 2), like the other text
 * formats' parse errors.
 */

export interface WalkResult {
  readonly manifests: readonly ParsedManifest[];
  /** Файлы-warning'и (skipped kustomization, parse errors etc.). */
  readonly issues: readonly ModelIssue[];
}

const YAML_EXT = new Set([".yaml", ".yml"]);

const HIDDEN_DIR_PREFIX = ".";

/** Cheap pre-filter before lexing for `looksLikeHelmTemplate`. */
const HELM_MARKER = "{{";

/**
 * Whether `{{` appears outside quoted / block scalar values. A Helm action
 * at a value or line start (`name: {{ .Release.Name }}`, `{{- if … }}`)
 * lexes as two adjacent flow-map starts; inside `"…"`, `'…'`, `|` / `>`
 * bodies or comments it is ordinary text. A `{{` in the middle of a plain
 * scalar (`echo {{inputs.x}}`) parses as a string and is left alone too —
 * rendered Argo / Go-template values use that form.
 */
export const looksLikeHelmTemplate = (content: string): boolean => {
  if (!content.includes(HELM_MARKER)) return false;
  let prev: string | undefined;
  for (const token of new Lexer().lex(content)) {
    if (
      token === "{" &&
      prev === "{" &&
      CST.tokenType(token) === "flow-map-start"
    ) {
      return true;
    }
    prev = token;
  }
  return false;
};

/**
 * `visited` key: Windows paths are case-insensitive, so `Base/` and
 * `base/` are the same directory there and must not be walked twice.
 */
export const pathKey = (
  absPath: string,
  platform: NodeJS.Platform = process.platform,
): string => (platform === "win32" ? absPath.toLowerCase() : absPath);

const helmError = (filePath: string): Error =>
  new Error(
    `Helm template detected at ${filePath}. aact's k8s loader does not render Helm; run \`helm template <release> <chart> > rendered.yaml\` and point aact at the rendered output.`,
  );

const byName = (a: { name: string }, b: { name: string }): number => {
  if (a.name < b.name) return -1;
  return a.name > b.name ? 1 : 0;
};

/**
 * Walk entry path (file или dir) → flat list manifests.
 *
 * Kustomization chase: если встретили `kustomization.yaml` (как
 * entry-point ИЛИ в директории) — читаем `resources` поле и chase'им
 * каждый path рекурсивно. Cycle protection через `visited` set по
 * absolute paths — kustomize allows overlay-references на base
 * directories, потенциальный source циклов.
 */
export const walkManifests = async (entryPath: string): Promise<WalkResult> => {
  const resolved = path.resolve(entryPath);
  const stat = await fs.stat(resolved);

  const manifests: ParsedManifest[] = [];
  const issues: ModelIssue[] = [];
  const visited = new Set<string>();

  if (stat.isFile()) {
    await parseEntry(resolved, manifests, issues, visited);
  } else if (stat.isDirectory()) {
    await walkDirectory(resolved, manifests, issues, visited);
  } else {
    throw new Error(
      `Kubernetes source must be a file or directory: ${entryPath}.`,
    );
  }

  return {
    manifests: Object.freeze(manifests),
    issues: Object.freeze(issues),
  };
};

/**
 * Entry-point dispatcher: kustomization.yaml → resources chase,
 * regular YAML → parse как manifest file. Используется И на entry
 * level, И когда recursive directory walk натыкается на отдельный
 * файл.
 */
const parseEntry = async (
  absPath: string,
  manifests: ParsedManifest[],
  issues: ModelIssue[],
  visited: Set<string>,
): Promise<void> => {
  const key = pathKey(absPath);
  if (visited.has(key)) return;
  visited.add(key);

  const base = path.basename(absPath).toLowerCase();
  if (base === "kustomization.yaml" || base === "kustomization.yml") {
    const result = await resolveKustomization(absPath);
    issues.push(...result.issues);
    for (const resourcePath of result.resourcePaths) {
      try {
        const stat = await fs.stat(resourcePath);
        if (stat.isDirectory()) {
          await walkDirectory(resourcePath, manifests, issues, visited);
        } else if (stat.isFile()) {
          await parseEntry(resourcePath, manifests, issues, visited);
        }
      } catch {
        issues.push({
          kind: "loader-warning",
          source: "kubernetes",
          code: "kustomize-resource-missing",
          message: `Kustomize resource not found: ${resourcePath} (referenced from ${absPath}).`,
        });
      }
    }
    return;
  }

  await parseFile(absPath, manifests, issues);
};

/**
 * Recursive YAML walker. Если в директории есть `kustomization.yaml`,
 * следуем ТОЛЬКО за её `resources` field (kustomize convention —
 * sibling файлы НЕ авто-applied, только referenced). Если нет —
 * walk siblings + recurse в поддиректории как обычно.
 */
const walkDirectory = async (
  dir: string,
  manifests: ParsedManifest[],
  issues: ModelIssue[],
  visited: Set<string>,
): Promise<void> => {
  // Sorted: readdir order is filesystem-dependent (ext4 hash order vs
  // APFS / NTFS name order), and toModel is first-wins on duplicate names.
  const entries = (await fs.readdir(dir, { withFileTypes: true })).sort(byName);
  const kustomization = entries.find(
    (e) =>
      e.isFile() &&
      (e.name === "kustomization.yaml" || e.name === "kustomization.yml"),
  );
  if (kustomization) {
    await parseEntry(
      path.join(dir, kustomization.name),
      manifests,
      issues,
      visited,
    );
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(HIDDEN_DIR_PREFIX)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkDirectory(full, manifests, issues, visited);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!YAML_EXT.has(ext)) continue;
    await parseEntry(full, manifests, issues, visited);
  }
};

const parseFile = async (
  filePath: string,
  manifests: ParsedManifest[],
  issues: ModelIssue[],
): Promise<void> => {
  const content = await fs.readFile(filePath, "utf8");
  if (looksLikeHelmTemplate(content)) {
    // Throw plain Error — `loadModel.ts` catches и пользователь видит
    // понятный совет (`helm template > rendered.yaml`). Не делаем
    // partial-success здесь: helm-templated файл не парсится в
    // valid YAML, и tail manifests могут оказаться garbage.
    throw helmError(filePath);
  }

  const docs = parseAllDocuments(content, YAML_PARSE_OPTIONS);
  // A `{{` the pre-check let through that still breaks the parse is a
  // template construct after all — say so rather than "bad YAML".
  if (content.includes(HELM_MARKER) && docs.some((d) => d.errors.length > 0)) {
    throw helmError(filePath);
  }
  assertYamlParsed(docs, filePath, "Kubernetes");
  const table = { source: content, file: filePath };
  for (const [docIndex, doc] of docs.entries()) {
    const json: unknown = doc.toJSON();
    if (!json || typeof json !== "object") continue; // empty doc
    const raw = json as Record<string, unknown>;
    const contents = doc.contents ?? undefined;
    if (isListKind(raw)) {
      pushListItems(table, doc, docIndex, raw, contents, manifests, issues);
      continue;
    }
    pushManifest(
      filePath,
      docIndex,
      raw,
      manifestLocation(table, contents, doc),
      manifests,
      issues,
    );
  }
};

const pushManifest = (
  filePath: string,
  docIndex: number,
  raw: Record<string, unknown>,
  location: SourceLocation | undefined,
  manifests: ParsedManifest[],
  issues: ModelIssue[],
  where = `doc[${docIndex}]`,
): void => {
  const manifest = toManifest(filePath, docIndex, raw, location);
  if (manifest === undefined) {
    issues.push({
      kind: "loader-warning",
      source: "kubernetes",
      code: "missing-kind-or-name",
      message: `Manifest at ${filePath} ${where} missing required apiVersion/kind/metadata.name — skipped.`,
    });
    return;
  }
  manifests.push(manifest);
};

/**
 * `kind: List` (and typed `*List`, e.g. `DeploymentList`) — what
 * `kubectl get -o yaml` prints. The real manifests live under `items`.
 */
const isListKind = (raw: Record<string, unknown>): boolean =>
  typeof raw.kind === "string" &&
  raw.kind.endsWith("List") &&
  Array.isArray(raw.items);

const pushListItems = (
  table: OffsetTable,
  doc: Document,
  docIndex: number,
  raw: Record<string, unknown>,
  contents: Node | undefined,
  manifests: ParsedManifest[],
  issues: ModelIssue[],
): void => {
  const items = raw.items as readonly unknown[];
  const itemsNode = findKeyPair(contents, "items", doc)?.value;
  const itemNodes = isSeq(itemsNode) ? itemsNode.items : [];
  for (const [itemIndex, item] of items.entries()) {
    const where = `doc[${docIndex}].items[${itemIndex}]`;
    const itemNode = itemNodes[itemIndex];
    const location = isMap(itemNode)
      ? manifestLocation(table, itemNode, doc)
      : undefined;
    pushManifest(
      table.file,
      docIndex,
      item && typeof item === "object" ? (item as Record<string, unknown>) : {},
      location,
      manifests,
      issues,
      where,
    );
  }
};

/**
 * Validate minimal k8s manifest shape + extract typed slots.
 * Возвращает `undefined` если manifest нерас распознаваемый
 * (missing apiVersion / kind / metadata.name) — caller'у issue
 * выставлять.
 */
/**
 * Where a manifest is declared: the `metadata.name` value (the line a reader
 * looks for), falling back to the start of the document. Node ranges from
 * `parseAllDocuments` are offsets into the whole file, so multi-document
 * files resolve to the right line.
 */
const manifestLocation = (
  table: OffsetTable,
  contents: Node | undefined,
  doc: Document,
): SourceLocation | undefined => {
  const nameNode = findKeyPair(
    findKeyPair(contents, "metadata", doc)?.value as Node | undefined,
    "name",
    doc,
  )?.value;
  if (isScalar(nameNode) && Array.isArray(nameNode.range)) {
    return rangeToLocation(table, nameNode.range);
  }
  return Array.isArray(contents?.range)
    ? rangeToLocation(table, contents.range)
    : undefined;
};

const toManifest = (
  filePath: string,
  docIndex: number,
  raw: Record<string, unknown>,
  sourceLocation: SourceLocation | undefined,
): ParsedManifest | undefined => {
  const apiVersion = raw.apiVersion;
  const kind = raw.kind;
  if (typeof apiVersion !== "string" || apiVersion.length === 0)
    return undefined;
  if (typeof kind !== "string" || kind.length === 0) return undefined;

  const meta = extractMetadata(raw.metadata);
  if (meta === undefined) return undefined;

  const spec =
    raw.spec && typeof raw.spec === "object"
      ? (raw.spec as Record<string, unknown>)
      : undefined;

  return Object.freeze({
    filePath,
    docIndex,
    apiVersion,
    kind,
    metadata: meta,
    spec,
    raw,
    ...(sourceLocation ? { sourceLocation } : {}),
  } satisfies ParsedManifest);
};

const extractMetadata = (raw: unknown): ParsedMetadata | undefined => {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const name = r.name;
  if (typeof name !== "string" || name.length === 0) return undefined;
  const namespace = typeof r.namespace === "string" ? r.namespace : undefined;
  const labels = extractStringRecord(r.labels);
  const annotations = extractStringRecord(r.annotations);
  return Object.freeze({
    name,
    ...(namespace ? { namespace } : {}),
    labels,
    annotations,
  });
};

const extractStringRecord = (
  raw: unknown,
): Readonly<Record<string, string>> => {
  if (!raw || typeof raw !== "object") return Object.freeze({});
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
    else if (typeof v === "number" || typeof v === "boolean")
      out[k] = String(v);
  }
  return Object.freeze(out);
};
