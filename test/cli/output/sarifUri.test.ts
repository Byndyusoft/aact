import fs from "node:fs/promises";
import os from "node:os";
import { pathToFileURL } from "node:url";

import path from "pathe";

import {
  computeRepoRoot,
  sarifArtifactLocation,
  srcRootUri,
} from "../../../src/cli/output/sarifUri";

describe("sarifArtifactLocation", () => {
  it("returns uri 'unknown' without a file", () => {
    expect(sarifArtifactLocation(undefined, "/repo")).toEqual({
      uri: "unknown",
    });
    expect(sarifArtifactLocation(null, "/repo")).toEqual({ uri: "unknown" });
  });

  it("relativises a file inside the repo and tags it SRCROOT", () => {
    expect(sarifArtifactLocation("/repo/docs/arch.puml", "/repo")).toEqual({
      uri: "docs/arch.puml",
      uriBaseId: "SRCROOT",
    });
  });

  it("percent-encodes each segment (spaces, non-ASCII, #)", () => {
    expect(
      sarifArtifactLocation("/repo/my docs/архитектура#1.puml", "/repo/"),
    ).toEqual({
      uri: "my%20docs/%D0%B0%D1%80%D1%85%D0%B8%D1%82%D0%B5%D0%BA%D1%82%D1%83%D1%80%D0%B0%231.puml",
      uriBaseId: "SRCROOT",
    });
  });

  it("emits a file: URL for a file outside the repo, never a raw path", () => {
    const location = sarifArtifactLocation("/elsewhere/a b.puml", "/repo");
    expect(location).toEqual({
      uri: pathToFileURL("/elsewhere/a b.puml").href,
    });
    expect(location.uri).toContain("a%20b.puml");
  });

  it("does not treat a sibling with a shared prefix as inside", () => {
    expect(
      sarifArtifactLocation("/repo-other/a.puml", "/repo").uriBaseId,
    ).toBeUndefined();
  });

  it("falls back to a file: URL for the repo root itself", () => {
    expect(sarifArtifactLocation("/repo", "/repo").uriBaseId).toBeUndefined();
  });

  it("resolves a relative path against cwd", () => {
    expect(sarifArtifactLocation("arch.puml", process.cwd())).toEqual({
      uri: "arch.puml",
      uriBaseId: "SRCROOT",
    });
  });

  it("compares case-insensitively on win32 (cwd typed in another case)", () => {
    expect(
      sarifArtifactLocation(
        "c:/users/me/proj/docs/Arch.puml",
        "C:/Users/Me/Proj",
        "win32",
      ),
    ).toEqual({ uri: "docs/Arch.puml", uriBaseId: "SRCROOT" });
  });

  it("stays case-sensitive on posix", () => {
    expect(
      sarifArtifactLocation("/Repo/a.puml", "/repo", "linux").uriBaseId,
    ).toBeUndefined();
  });

  it("emits a drive-letter file: URL outside the repo on win32", () => {
    expect(
      sarifArtifactLocation("D:/other/a b.puml", "C:/repo", "win32"),
    ).toEqual({ uri: "file:///D:/other/a%20b.puml" });
  });

  it("follows symlinks so /tmp and its realpath agree", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-sarif-uri-"));
    try {
      const file = path.join(dir, "a.puml");
      await fs.writeFile(file, "");
      const real = await fs.realpath(dir);
      expect(sarifArtifactLocation(file, real)).toEqual({
        uri: "a.puml",
        uriBaseId: "SRCROOT",
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("srcRootUri", () => {
  it("is a file: URL ending in a slash", () => {
    const uri = srcRootUri("/some where");
    expect(uri).toBe(pathToFileURL("/some where/").href);
    expect(uri.endsWith("/")).toBe(true);
  });

  it("builds a drive-letter URL on win32", () => {
    expect(srcRootUri("C:/Users/Me Too", "win32")).toBe(
      "file:///C:/Users/Me%20Too/",
    );
  });
});

describe("computeRepoRoot", () => {
  // Windows drive letters come back in whichever case git chose.
  const fold = (p: string): string =>
    process.platform === "win32" ? p.toLowerCase() : p;

  it("returns the git top-level inside a checkout", () => {
    // The test suite itself runs inside the aact checkout.
    const expected = path.resolve(import.meta.dirname, "../../..");
    expect(fold(path.normalize(computeRepoRoot()))).toBe(fold(expected));
  });

  it("falls back to cwd outside a git checkout", async () => {
    const dir = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "aact-no-git-")),
    );
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      expect(fold(path.normalize(computeRepoRoot()))).toBe(
        fold(path.normalize(dir)),
      );
    } finally {
      process.chdir(cwd);
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
