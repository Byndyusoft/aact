import { existsSync } from "node:fs";

import { loadConfig } from "c12";
import { createJiti } from "jiti";
import { basename, dirname, isAbsolute, join, resolve } from "pathe";
import * as v from "valibot";

import type { AactConfig } from "../config";
import { AactConfigSchema } from "../config";
import { knownFormatNames, loadFormat } from "../formats/registry";
import { canLoad } from "../formats/types";
import type { RuleDefinition, RuleOptionsIssue } from "../rules/types";
import { ToolError } from "./output";

/**
 * Simple two-shape matcher для format.defaultPattern:
 *   - "*.puml" → extension match (ends with ".puml")
 *   - "workspace.json" → basename exact match
 *
 * Полноценный glob-engine не нужен — patterns в registry короткие и
 * предсказуемые. Format может объявить массив patterns (compose
 * shipит 4 канонических имени), iterate'ируем и матчим первый
 * подходящий.
 */
const matchesPattern = (
  filePath: string,
  pattern: string | readonly string[],
): boolean => {
  const patterns = typeof pattern === "string" ? [pattern] : pattern;
  return patterns.some((p) =>
    p.startsWith("*")
      ? filePath.endsWith(p.slice(1))
      : basename(filePath) === p,
  );
};

/**
 * Validate каждый customRules entry — это `RuleDefinition` (name/description/
 * check required; fix optional). valibot v.array(v.any()) принимает любую
 * структуру; shape-check здесь даёт actionable error до того как rule
 * попытается выполниться.
 *
 * Conflict detection (name vs built-in / другой custom) — отдельно в check.ts
 * на activation time, потому что требует registry knowledge.
 */
const validateCustomRules = (
  entries: readonly unknown[],
): readonly RuleDefinition[] => {
  const validated: RuleDefinition[] = [];
  for (const [i, raw] of entries.entries()) {
    if (!raw || typeof raw !== "object") {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}]: expected RuleDefinition object (got ${typeof raw})`,
        { index: String(i) },
      );
    }
    const rule = raw as Record<string, unknown>;
    if (typeof rule.name !== "string" || !rule.name) {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}]: missing "name" (must be non-empty string)`,
        { index: String(i) },
      );
    }
    if (typeof rule.description !== "string") {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}] "${rule.name}": missing "description" string`,
        { index: String(i), name: rule.name },
      );
    }
    if (typeof rule.check !== "function") {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}] "${rule.name}": "check" must be a function`,
        { index: String(i), name: rule.name },
      );
    }
    if (rule.fix !== undefined && typeof rule.fix !== "function") {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}] "${rule.name}": "fix" must be a function if provided`,
        { index: String(i), name: rule.name },
      );
    }
    if (rule.optionsSchema !== undefined && !isStandardSchema(rule)) {
      throw new ToolError(
        "config.invalidCustomRule",
        `customRules[${i}] "${rule.name}": "optionsSchema" must be a Standard Schema (Valibot, Zod 3.24+, ArkType)`,
        { index: String(i), name: rule.name },
      );
    }
    validated.push(rule as unknown as RuleDefinition);
  }
  return validated;
};

/** ArkType schemas are functions, the others are objects. */
const isStandardSchema = (rule: Record<string, unknown>): boolean => {
  const schema = rule.optionsSchema as RuleDefinition["optionsSchema"] | null;
  return typeof schema?.["~standard"]?.validate === "function";
};

const describeOptionsIssue = (
  ruleName: string,
  issue: RuleOptionsIssue,
): string => {
  const at = ["rules", ruleName, ...(issue.path ?? [])]
    .map((part) => String(typeof part === "object" ? part.key : part))
    .join(".");
  return `${at}: ${issue.message}`;
};

/**
 * Check `rules.<name>` of custom rules that declare an `optionsSchema`
 * and replace the options with the schema's output. `true` / `false`
 * only switch a rule on and off, so they are not options.
 */
const applyOptionsSchemas = async (
  rules: AactConfig["rules"],
  customRules: readonly RuleDefinition[] | undefined,
  configPath: string | undefined,
): Promise<AactConfig["rules"]> => {
  if (!rules) return rules;
  const checked: Record<string, unknown> = { ...rules };
  for (const { name, optionsSchema } of customRules ?? []) {
    const options = checked[name];
    if (!optionsSchema || options === undefined || typeof options === "boolean")
      continue;
    const result = await optionsSchema["~standard"].validate(options);
    if (result.issues) {
      throw new ToolError(
        "config.invalidSchema",
        `aact config failed schema validation: ${result.issues
          .map((issue) => describeOptionsIssue(name, issue))
          .join("; ")}`,
        { ...(configPath ? { path: configPath } : {}), rule: name },
      );
    }
    checked[name] = result.value;
  }
  return checked;
};

const inferSourceType = async (filePath: string): Promise<string> => {
  for (const name of knownFormatNames()) {
    const fmt = await loadFormat(name);
    if (!canLoad(fmt) || !fmt.defaultPattern) continue;
    if (matchesPattern(filePath, fmt.defaultPattern)) return name;
  }
  const known = knownFormatNames().join(", ");
  throw new ToolError(
    "format.unknown",
    `Cannot infer source format from "${filePath}". Add explicit \`source.type\` to aact.config.ts (known: ${known}).`,
    { path: filePath },
  );
};

/** Dotted key path of a valibot issue (`rules.crud.repoTags`), or
 *  `undefined` for a root-level issue. Numeric keys keep the index. */
const issuePath = (issue: {
  path?: readonly { key?: unknown }[];
}): string | undefined => {
  const keys = (issue.path ?? [])
    .map((item) => item.key)
    .filter((key) => typeof key === "string" || typeof key === "number");
  return keys.length > 0 ? keys.join(".") : undefined;
};

interface IssueLike {
  readonly message: string;
  readonly path?: readonly { key?: unknown }[];
  readonly issues?: readonly IssueLike[];
}

/**
 * A union (`boolean | { …options }`) fails with one vague top-level
 * issue — "Expected (boolean | Object) but received Object". Its
 * sub-issues say what is actually wrong; the ones with the longest path
 * belong to the branch that got furthest (the object form, failing on
 * one key). Sub-issue paths are relative to the union, so they are
 * re-rooted onto the parent's path.
 */
const mostSpecific = (issue: IssueLike): readonly IssueLike[] => {
  const base = issue.path ?? [];
  const leaves = (issue.issues ?? [])
    .filter((sub) => (sub.path?.length ?? 0) > 0)
    .flatMap((sub) =>
      mostSpecific({ ...sub, path: [...base, ...(sub.path ?? [])] }),
    );
  if (leaves.length === 0) return [issue];
  const depth = (i: IssueLike): number => i.path?.length ?? 0;
  const deepest = Math.max(...leaves.map((leaf) => depth(leaf)));
  return leaves.filter((leaf) => depth(leaf) === deepest);
};

const describeError = (error: unknown): string => {
  if (error instanceof v.ValiError) {
    const issues = (error.issues as readonly IssueLike[]).flatMap((issue) =>
      mostSpecific(issue),
    );
    return issues
      .map((issue) => {
        const at = issuePath(issue);
        return at === undefined ? issue.message : `${at}: ${issue.message}`;
      })
      .join("; ");
  }
  if (error instanceof Error) return error.message;
  return String(error);
};

interface RawConfigResult {
  readonly raw: unknown;
  /** Absolute path to the config file c12 actually resolved (whether
   *  via explicit `--config` or default discovery in cwd / parents).
   *  `null` when no file was found — c12 returns an empty config in
   *  that case, which we surface as `config.missingSource` upstream. */
  readonly configFile: string | null;
}

const loadRawConfig = async (
  configPath: string | undefined,
): Promise<RawConfigResult> => {
  try {
    // c12 v4 tries a bare native `import()` of the config before falling
    // back to jiti. On Node ≥22.18 that native attempt on a .ts file in a
    // project without `"type": "module"` makes Node print a "Failed to
    // load the ES module" warning to stderr on *every* command, even
    // though the jiti fallback then loads the config fine. Supplying a
    // jiti-backed `import` up front skips the noisy native attempt (jiti
    // keeps `tryNative` off by default) and makes config loading
    // identical across Node versions. Options mirror c12's own fallback.
    const jiti = createJiti(join(process.cwd(), configPath ?? "/"), {
      interopDefault: true,
      moduleCache: false,
    });
    const result = await loadConfig({
      name: "aact",
      import: (id) => jiti.import(id),
      ...(configPath ? { configFile: configPath } : {}),
    });
    return {
      raw: result.config,
      configFile:
        result.configFile ?? (configPath ? resolve(configPath) : null),
    };
  } catch (error) {
    throw new ToolError(
      "config.loadFailed",
      `Failed to load aact config: ${describeError(error)}`,
      configPath ? { path: configPath } : undefined,
    );
  }
};

/**
 * `source.options` — per-format shape, so the top-level schema can't
 * check it; the format does, through `Format.loadOptionsSchema`. A
 * format without a schema takes no options at all — silently ignoring
 * a mistyped block is exactly the failure this guards against.
 */
const validateSourceOptions = async (
  type: string,
  options: unknown,
  configPath: string | undefined,
): Promise<void> => {
  const format = await loadFormat(type);
  const details: Record<string, string> = configPath
    ? { path: configPath, type }
    : { type };
  if (format.loadOptionsSchema === undefined) {
    throw new ToolError(
      "config.invalidSchema",
      `source.options is not accepted for format "${type}": it has no load options. Remove the block from aact.config.ts.`,
      details,
    );
  }
  const result = v.safeParse(format.loadOptionsSchema, options);
  if (result.success) return;

  // An unknown key is the common mistake (a typo, or options copied from
  // another format), and valibot words it as "Expected never but received
  // …". Name the key and list what the format does accept instead.
  const unknownKeys = result.issues
    .filter((issue) => issue.type === "strict_object")
    .map((issue) => String(issue.path?.at(-1)?.key));
  const schema = format.loadOptionsSchema as { entries?: object };
  const accepted = schema.entries ? Object.keys(schema.entries) : [];
  if (unknownKeys.length > 0 && accepted.length === 0) {
    throw new ToolError(
      "config.invalidSchema",
      `source.options is not accepted for format "${type}": it has no load options (got ${quoteAll(unknownKeys)}). Remove the block from aact.config.ts.`,
      details,
    );
  }
  if (unknownKeys.length > 0) {
    throw new ToolError(
      "config.invalidSchema",
      `Unknown source.options key ${quoteAll(unknownKeys)} for format "${type}". Accepted keys: ${accepted.join(", ")}.`,
      details,
    );
  }
  throw new ToolError(
    "config.invalidSchema",
    `source.options for format "${type}" failed schema validation: ${describeError(new v.ValiError(result.issues))}`,
    details,
  );
};

const quoteAll = (keys: readonly string[]): string =>
  keys.map((key) => `"${key}"`).join(", ");

const parseConfig = (
  raw: unknown,
  configPath: string | undefined,
): v.InferOutput<typeof AactConfigSchema> => {
  try {
    return v.parse(AactConfigSchema, raw);
  } catch (error) {
    throw new ToolError(
      "config.invalidSchema",
      `aact config failed schema validation: ${describeError(error)}`,
      configPath ? { path: configPath } : undefined,
    );
  }
};

const isAbsent = (raw: unknown): boolean => {
  if (!raw) return true;
  // c12 returns {} when no config file is found in cwd / parents. Treat as
  // absent so commands that tolerate "no config" (like `rule list`) can
  // differentiate from a real schema-invalid config.
  return typeof raw === "object" && Object.keys(raw).length === 0;
};

const resolveConfigRelativePath = (
  filePath: string,
  configFile: string | null,
): string => {
  if (isAbsolute(filePath) || !configFile) return filePath;
  return resolve(dirname(configFile), filePath);
};

export interface LoadedConfig {
  readonly config: AactConfig;
  /** Absolute path to the resolved config file. `null` when caller
   *  explicitly passed no file (e.g. `rule list` swallows
   *  `config.missingSource`). Surfaces in `envelope.meta.configPath`
   *  so agents see *where* the config was loaded from, not just
   *  whether a `--config` flag was used. */
  readonly configPath: string | null;
}

export const loadAndValidateConfig = async (
  configPath?: string,
  /**
   * A positional SOURCE given on the command line. A config that only
   * sets `rules` (no `source`) is valid then: the positional fills the
   * gap before validation, so the config's rules still apply.
   */
  positionalSource?: string,
): Promise<LoadedConfig> => {
  const loaded = await loadRawConfig(configPath);
  const { configFile } = loaded;
  const raw =
    positionalSource !== undefined &&
    typeof loaded.raw === "object" &&
    loaded.raw !== null &&
    !isAbsent(loaded.raw) &&
    (loaded.raw as { source?: unknown }).source === undefined
      ? { ...loaded.raw, source: resolve(positionalSource) }
      : loaded.raw;

  // An explicit `--config` that points nowhere is a typo, not "no config":
  // name the path so it is not mistaken for the discovery fallback.
  // c12 resolves extension-less names (`--config aact.config`), so only
  // the case where it found nothing *and* the literal path is absent
  // counts as missing.
  if (
    configPath !== undefined &&
    isAbsent(raw) &&
    !existsSync(resolve(configPath)) &&
    !(configFile !== null && existsSync(configFile))
  ) {
    throw new ToolError(
      "config.loadFailed",
      `Config file not found: ${configPath}`,
      { path: configPath },
    );
  }

  if (isAbsent(raw)) {
    throw new ToolError(
      "config.missingSource",
      "No aact config found. Create an aact.config.ts file (run `aact init` to scaffold).",
    );
  }

  try {
    return await validateLoaded(raw, configFile, configPath);
  } catch (error) {
    // The file *was* found — whatever went wrong is inside it. Remember
    // where, so the error envelope names the config (meta.configPath)
    // even when it came from discovery rather than `--config`.
    if (typeof error === "object" && error !== null && configFile !== null) {
      failedConfigPaths.set(error, configFile);
    }
    throw error;
  }
};

const failedConfigPaths = new WeakMap<object, string>();

/**
 * Absolute path of the config file a `loadAndValidateConfig` rejection
 * came from, when the file was found but its content was rejected
 * (schema, custom rules, source options). `undefined` otherwise.
 */
export const configPathOfFailure = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null
    ? failedConfigPaths.get(error)
    : undefined;

const validateLoaded = async (
  raw: unknown,
  configFile: string | null,
  configPath: string | undefined,
): Promise<LoadedConfig> => {
  const parsed = parseConfig(raw, configFile ?? configPath);
  const configBase = configFile;

  // Normalize source: string shorthand → object form, infer type if missing.
  const rawSource =
    typeof parsed.source === "string" ? { path: parsed.source } : parsed.source;
  const type = rawSource.type ?? (await inferSourceType(rawSource.path));
  const sourcePath = resolveConfigRelativePath(rawSource.path, configBase);
  const sourceOptions: unknown =
    "options" in rawSource && rawSource.options !== undefined
      ? rawSource.options
      : undefined;

  // Validate explicit type against registry — fail fast вместо deferred
  // "Unknown format" из loadModel. Inferred type гарантированно валиден.
  if (rawSource.type && !knownFormatNames().includes(type)) {
    throw new ToolError(
      "format.unknown",
      `Unknown source.type "${type}" in aact.config.ts (known: ${knownFormatNames().join(", ")}).`,
      { type },
    );
  }

  if (sourceOptions !== undefined) {
    await validateSourceOptions(type, sourceOptions, configFile ?? undefined);
  }

  const customRules = parsed.customRules
    ? validateCustomRules(parsed.customRules)
    : undefined;
  const rules = await applyOptionsSchemas(
    parsed.rules,
    customRules,
    configFile ?? undefined,
  );

  // `generate.kubernetes.path` is a filesystem location written next to
  // the config, like `source.path` — resolve it the same way so
  // `aact generate` from a subdirectory does not scatter manifests.
  const generate =
    parsed.generate?.kubernetes?.path === undefined
      ? parsed.generate
      : {
          ...parsed.generate,
          kubernetes: {
            ...parsed.generate.kubernetes,
            path: resolveConfigRelativePath(
              parsed.generate.kubernetes.path,
              configBase,
            ),
          },
        };

  return {
    config: {
      ...parsed,
      ...(generate === undefined ? {} : { generate }),
      ...(rules === undefined ? {} : { rules }),
      customRules,
      source: {
        path: sourcePath,
        type,
        ...(sourceOptions === undefined ? {} : { options: sourceOptions }),
      },
    },
    configPath: configFile,
  };
};
