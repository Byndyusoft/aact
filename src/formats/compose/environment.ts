import { hostsInEnvVar } from "../_shared/envRefs";
import { interpolate } from "../_shared/interpolate";
import type { ParsedService } from "./types";

/** `environment:` as a mapping, whichever form it is written in. */
export const normalizeEnvironment = (
  raw: unknown,
): Readonly<Record<string, string>> => {
  if (!raw || typeof raw !== "object") return {};
  const entries = Array.isArray(raw)
    ? raw
        .filter((item) => typeof item === "string")
        .map((item): [string, unknown] => {
          const equals = item.indexOf("=");
          return equals === -1
            ? [item, ""]
            : [item.slice(0, equals), item.slice(equals + 1)];
        })
    : Object.entries(raw as Record<string, unknown>);
  return Object.fromEntries(
    entries.map(([key, value]) => [
      key,
      typeof value === "string" || typeof value === "number"
        ? String(value)
        : "",
    ]),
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

/** Services this one talks to according to `environment` and `links`,
 *  each with the attribute it was found in. */
export const environmentTargets = (
  service: ParsedService,
  hosts: ReadonlyMap<string, string>,
): ReadonlyMap<string, "environment" | "links"> => {
  const targets = new Map<string, "environment" | "links">();
  for (const link of stringList(service.links)) {
    const target = hosts.get(link.split(":")[0]);
    if (target !== undefined) targets.set(target, "links");
  }
  const environment = normalizeEnvironment(service.environment);
  for (const [name, value] of Object.entries(environment)) {
    for (const host of hostsInEnvVar(name, interpolate(value))) {
      const target = hosts.get(host);
      if (target !== undefined && !targets.has(target)) {
        targets.set(target, "environment");
      }
    }
  }
  return targets;
};
