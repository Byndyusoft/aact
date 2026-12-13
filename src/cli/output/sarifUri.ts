import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

import path from "pathe";

import type { SarifArtifactLocation } from "./sarifReporter";

/**
 * GitHub Code Scanning matches `artifactLocation.uri` against the
 * **repository root**, not the working directory the tool was run
 * from. Look up the git top-level via `git rev-parse` — succeeds in
 * any subdir of a repo — and fall back to cwd outside a git checkout.
 *
 * Sync, but runs once per SARIF emit. `cwd()` is read at call time, so
 * tests that change cwd between invocations see the right base.
 */
export const computeRepoRoot = (): string => {
  try {
    const out = execFileSync(
      // eslint-disable-next-line sonarjs/no-os-command-from-path -- `git` is universally PATH-installed; aact is itself a CLI tool that already trusts the user's shell environment.
      "git",
      ["rev-parse", "--show-toplevel"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    return out || process.cwd();
  } catch {
    return process.cwd();
  }
};

/**
 * Resolve symlinks (macOS `/tmp` ↔ `/private/tmp`) and, on Windows, the
 * on-disk letter case (`realpathSync.native`), so a cwd typed as
 * `c:\users\me` still lines up with git's `C:/Users/me`. Paths that do
 * not exist keep their spelling; the comparison below copes with case.
 */
const canonical = (p: string): string => {
  try {
    return path.normalize(realpathSync.native(p));
  } catch {
    return path.normalize(p);
  }
};

const withTrailingSlash = (p: string): string =>
  p.endsWith("/") ? p : `${p}/`;

/** `file:` URL of a directory or file, for the host OS or a given one. */
const toFileUrl = (p: string, platform: NodeJS.Platform): string =>
  pathToFileURL(p, { windows: platform === "win32" }).href;

/** `originalUriBaseIds.SRCROOT` for a repo root — always ends in `/`. */
export const srcRootUri = (
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): string => toFileUrl(withTrailingSlash(canonical(repoRoot)), platform);

/**
 * SARIF `artifactLocation` for a source file. Inside the repo root it is
 * a relative URI reference (each segment percent-encoded — spaces and
 * non-ASCII would otherwise make it an invalid URI) resolved against
 * `SRCROOT`. Outside the root it is an absolute `file:` URL, never a raw
 * filesystem path. Windows compares case-insensitively, as NTFS does.
 */
export const sarifArtifactLocation = (
  filePath: string | null | undefined,
  repoRoot: string,
  platform: NodeJS.Platform = process.platform,
): SarifArtifactLocation => {
  if (!filePath) return { uri: "unknown" };
  const absolute = canonical(
    path.isAbsolute(filePath) ? filePath : path.resolve(filePath),
  );
  const root = withTrailingSlash(canonical(repoRoot));
  const fold = (s: string): string =>
    platform === "win32" ? s.toLowerCase() : s;
  if (fold(absolute).startsWith(fold(root))) {
    const relative = absolute.slice(root.length);
    if (relative.length > 0) {
      return {
        uri: relative.split("/").map(encodeURIComponent).join("/"),
        uriBaseId: "SRCROOT",
      };
    }
  }
  return { uri: toFileUrl(absolute, platform) };
};
