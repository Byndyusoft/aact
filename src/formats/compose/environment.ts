import { hostsInEnvVar } from "../_shared/envRefs";
import { interpolate } from "../_shared/interpolate";
import type { ParsedService } from "./types";

/** `environment:` as a mapping, whichever form it is written in. A name
 *  without a value takes it from `variables`. */
export const normalizeEnvironment = (
  raw: unknown,
  variables?: ReadonlyMap<string, string>,
): Readonly<Record<string, string>> => {
  if (!raw || typeof raw !== "object") return {};
  const entries = Array.isArray(raw)
    ? raw
        .filter((item) => typeof item === "string")
        .map((item): [string, unknown] => {
          const equals = item.indexOf("=");
          return equals === -1
            ? [item, null]
            : [item.slice(0, equals), item.slice(equals + 1)];
        })
    : Object.entries(raw as Record<string, unknown>);
  return Object.fromEntries(
    entries.map(([key, value]) => {
      const given = value ?? variables?.get(key);
      const isText = typeof given === "string" || typeof given === "number";
      return [key, isText ? String(given) : ""];
    }),
  );
};

export const stringList = (raw: unknown): readonly string[] =>
  Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : [];

/**
 * Every name other containers can reach a service by: its key,
 * `container_name`, `hostname` and network aliases.
 */
export const buildHostIndex = (
  services: Readonly<Record<string, ParsedService>>,
): ReadonlyMap<string, string> => {
  const index = new Map<string, string>();
  for (const [name, service] of Object.entries(services)) {
    const { container_name: containerName, hostname, networks } = service;
    const aliases =
      networks && typeof networks === "object" && !Array.isArray(networks)
        ? Object.values(networks as Record<string, unknown>).flatMap(
            (network) =>
              stringList((network as { aliases?: unknown } | null)?.aliases),
          )
        : [];
    for (const host of [containerName, hostname, ...aliases]) {
      if (typeof host === "string" && !index.has(host)) index.set(host, name);
    }
  }
  // The service key always wins over someone else's alias.
  for (const name of Object.keys(services)) index.set(name, name);
  return index;
};

type TargetSource = "environment" | "env_file" | "links";

/** Services this one talks to according to `environment`, `env_file` and
 *  `links`, each with the attribute it was found in. */
export const environmentTargets = (
  service: ParsedService,
  hosts: ReadonlyMap<string, string>,
): ReadonlyMap<string, TargetSource> => {
  const targets = new Map<string, TargetSource>();
  for (const link of stringList(service.links)) {
    const target = hosts.get(link.split(":")[0]);
    if (target !== undefined) targets.set(target, "links");
  }
  const environment = normalizeEnvironment(service.environment);
  const collect = (name: string, value: string, from: TargetSource): void => {
    for (const host of hostsInEnvVar(name, interpolate(value))) {
      const target = hosts.get(host);
      if (target !== undefined && !targets.has(target)) {
        targets.set(target, from);
      }
    }
  };
  for (const [name, value] of Object.entries(environment)) {
    collect(name, value, "environment");
  }
  // `environment` wins over the same name in an env file.
  for (const [name, value] of Object.entries(service.envFileValues ?? {})) {
    if (!Object.hasOwn(environment, name)) collect(name, value, "env_file");
  }
  return targets;
};
