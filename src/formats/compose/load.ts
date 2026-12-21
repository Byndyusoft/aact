import { access } from "node:fs/promises";

import nodePath from "pathe";

import type { ModelIssue } from "../../model";
import type { LoadResult } from "../types";
import { resolveEnvFiles } from "./envFiles";
import { resolveExtends } from "./extends";
import { resolveIncludes } from "./include";
import { resolveLabelKeys } from "./labels";
import { toModel } from "./toModel";
import type { ComposeLoadOptions } from "./types";

/** `compose.yaml` + `compose.override.yaml` — the pair `docker compose up`
 *  merges by itself. */
const OVERRIDE_NAMES: readonly string[] = [
  "compose.override.yml",
  "compose.override.yaml",
  "docker-compose.override.yml",
  "docker-compose.override.yaml",
];

/**
 * The override file is not merged unasked: it usually holds local
 * development tweaks. But `docker compose` does merge it, so say so —
 * unless `overrides` is set (`[]` is enough).
 */
const unusedOverrideIssue = async (
  file: string,
  options: ComposeLoadOptions,
): Promise<readonly ModelIssue[]> => {
  if (options.overrides !== undefined) return [];
  if (!/^(?:docker-)?compose\.ya?ml$/u.test(nodePath.basename(file))) return [];
  for (const name of OVERRIDE_NAMES) {
    try {
      await access(nodePath.join(nodePath.dirname(file), name));
    } catch {
      continue;
    }
    return [
      {
        kind: "loader-warning",
        source: "compose",
        code: "override-not-loaded",
        message: `${name} next to ${nodePath.basename(file)} was not merged. Set source.options.overrides to ["${name}"] to include it, or to [] to silence this note.`,
      },
    ];
  }
  return [];
};

/**
 * Public entry point Compose Format'а. Принимает путь к compose-файлу
 * (entry), резолвит `include:` и `extends:`, мерджит, проектирует в Model.
 *
 * Options передаются от `AactConfig.source.options` через CLI runner
 * → `Format.load(path, options)`. Если caller не передаёт options —
 * loader использует defaults (наiming = "as-is", image heuristic =
 * built-in `postgres`/`kafka`/etc, никаких skip / overrides,
 * сервисы всех profiles).
 */
export const load = async (
  path: string,
  options?: unknown,
): Promise<LoadResult> => {
  const composeOptions = (options ?? {}) as ComposeLoadOptions;
  const resolved = await resolveIncludes(
    path,
    composeOptions.overrides,
    composeOptions.envFiles,
  );
  const extended = await resolveExtends(
    resolved.files,
    resolveLabelKeys(composeOptions.labels),
  );
  const {
    services,
    issues: envIssues,
    absent,
  } = composeOptions.envRelations === false
    ? { services: extended.services, issues: [], absent: [] }
    : await resolveEnvFiles(extended.services);
  const { model, issues } = toModel({
    entryFile: path,
    files: resolved.files,
    services,
    options: composeOptions,
  });
  return {
    model,
    issues: [
      ...(await unusedOverrideIssue(path, composeOptions)),
      ...resolved.issues,
      ...extended.issues,
      ...envIssues,
      ...issues,
    ],
    absentFiles: [...resolved.absentFiles, ...absent],
  };
};
