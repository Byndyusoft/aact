import fs from "node:fs/promises";

import path from "pathe";

import type { ModelIssue } from "../../model";
import { parseDotenv, parseRawDotenv } from "../_shared/dotenv";
import { interpolate } from "../_shared/interpolate";
import { normalizeEnvironment } from "./environment";
import type { ResolvedService, ResolvedServices } from "./extends";
import type { IncludedFile } from "./include";

/** Variables for `${NAME}` in compose files: `.env`, never the shell —
 *  a model must not depend on who loads it. */
export type Variables = ReadonlyMap<string, string>;

/** One `env_file:` entry of a service. */
export interface EnvFileRef {
  readonly path: string;
  readonly required: boolean;
  /** `format: raw` — no quotes, no interpolation. */
  readonly raw: boolean;
  /** Variables of the compose file that lists it. */
  readonly variables: Variables;
}

export const envFileIssue = (code: string, message: string): ModelIssue => ({
  kind: "loader-warning",
  source: "compose",
  code,
  message,
});

/** Never quotes a line: it may hold a secret. */
const malformedIssues = (
  file: string,
  lines: readonly number[],
): ModelIssue[] =>
  lines.length === 0
    ? []
    : [
        envFileIssue(
          "env-file-malformed",
          `"${file}": line ${lines.join(", ")} is not a KEY=value assignment and was skipped`,
        ),
      ];

const readText = async (file: string): Promise<string | undefined> => {
  try {
    return await fs.readFile(file, "utf8");
  } catch {
    return undefined;
  }
};

/**
 * Read project-level env files: later ones win over earlier ones, and
 * `outer` — the including project — over them all. `optional` is for the
 * `.env` nobody asked for by name.
 */
export const readVariables = async (
  files: readonly string[],
  outer: Variables,
  optional: boolean,
): Promise<{
  variables: Variables;
  issues: readonly ModelIssue[];
  /** Optional files that are not there. */
  absent: readonly string[];
}> => {
  const absent: string[] = [];
  const own = new Map<string, string>();
  const issues: ModelIssue[] = [];
  for (const file of files) {
    const text = await readText(file);
    if (text === undefined) {
      if (optional) {
        absent.push(file);
      } else {
        issues.push(
          envFileIssue(
            "env-file-not-read",
            `Env file "${file}" cannot be read; variables from it stay unresolved`,
          ),
        );
      }
      continue;
    }
    const lines = parseDotenv(text, own, (name) => outer.get(name));
    issues.push(...malformedIssues(file, lines));
  }
  return { variables: new Map([...own, ...outer]), issues, absent };
};

/** Every string value of a parsed compose file as `docker compose config`
 *  means it: variables, defaults and `$$` replaced. Keys stay. */
export const interpolateTree = <T>(node: T, variables: Variables): T => {
  if (typeof node === "string") {
    return interpolate(node, (name) => variables.get(name)) as T;
  }
  if (Array.isArray(node)) {
    return node.map((item: unknown) => interpolateTree(item, variables)) as T;
  }
  if (!node || typeof node !== "object") return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      interpolateTree(value as unknown, variables),
    ]),
  ) as T;
};

/** `${CI:-false}` comes out of interpolation as text. */
const isFalse = (value: unknown): boolean =>
  value === false ||
  (typeof value === "string" && /^(?:false|no|off|n|0)$/iu.test(value));

/** `env_file:` in any of its forms: a path, a list, `{ path, … }`. */
export const envFileRefs = (
  raw: unknown,
  directory: string,
  variables: Variables,
): readonly EnvFileRef[] => {
  const refs: EnvFileRef[] = [];
  for (const item of Array.isArray(raw) ? (raw as unknown[]) : [raw]) {
    const entry = (typeof item === "string" ? { path: item } : item) as {
      path?: unknown;
      required?: unknown;
      format?: unknown;
    } | null;
    if (typeof entry?.path !== "string") continue;
    refs.push({
      path: path.resolve(directory, entry.path),
      required: !isFalse(entry.required),
      raw: entry.format === "raw",
      variables,
    });
  }
  return refs;
};

/** Fill in `envFileValues` of every service that has `env_file`. */
export const resolveEnvFiles = async (
  services: ResolvedServices,
): Promise<{
  services: ResolvedServices;
  issues: readonly ModelIssue[];
  /** Files marked `required: false` that are not there. */
  absent: readonly string[];
}> => {
  const absent = new Set<string>();
  const issues = new Map<string, ModelIssue>();
  const texts = new Map<string, Promise<string | undefined>>();
  const missing = new Map<string, string[]>();

  const load = async (
    name: string,
    resolved: ResolvedService,
  ): Promise<ResolvedService> => {
    const refs = (resolved.service.env_file ?? []) as readonly EnvFileRef[];
    if (refs.length === 0) return resolved;
    const environment = normalizeEnvironment(resolved.service.environment);
    const values = new Map(
      Object.entries(environment).filter(([, value]) => value !== ""),
    );
    const own = new Map(values);
    for (const ref of refs) {
      const pending = texts.get(ref.path) ?? readText(ref.path);
      texts.set(ref.path, pending);
      const text = await pending;
      if (text === undefined) {
        if (ref.required) {
          missing.set(ref.path, [...(missing.get(ref.path) ?? []), name]);
        } else {
          absent.add(ref.path);
        }
        continue;
      }
      const lines = ref.raw
        ? parseRawDotenv(text, values)
        : parseDotenv(
            text,
            values,
            (key) => ref.variables.get(key) ?? own.get(key),
          );
      for (const issue of malformedIssues(ref.path, lines)) {
        issues.set(ref.path, issue);
      }
    }
    const envFileValues = Object.fromEntries(values);
    const service = { ...resolved.service, envFileValues };
    return { ...resolved, service };
  };

  const out = new Map<IncludedFile, ReadonlyMap<string, ResolvedService>>();
  for (const [file, byName] of services) {
    const loaded = new Map<string, ResolvedService>();
    for (const [name, resolved] of byName) {
      loaded.set(name, await load(name, resolved));
    }
    out.set(file, loaded);
  }
  for (const [file, names] of missing) {
    const users = [...new Set(names)].join(", ");
    issues.set(
      file,
      envFileIssue(
        "env-file-not-read",
        `env_file "${file}" cannot be read (used by ${users}); relations from its variables are missing. Mark it "required: false" to silence this note.`,
      ),
    );
  }
  return { services: out, issues: [...issues.values()], absent: [...absent] };
};
