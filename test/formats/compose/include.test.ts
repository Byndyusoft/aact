import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { YamlParseError } from "../../../src/formats/_shared/yamlSourceMap";
import { pathKey, resolveIncludes } from "../../../src/formats/compose/include";
import { load } from "../../../src/formats/compose/load";

const makeDir = () => mkdtemp(join(tmpdir(), "aact-compose-include-"));

describe("resolveIncludes — simple cases", () => {
  it("loads a standalone compose file (no includes)", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(file, "services:\n  api:\n    image: nginx\n", "utf8");
    const result = await resolveIncludes(file);
    expect(result.files).toHaveLength(1);
    expect(result.files[0].file).toBe(file);
    expect(result.files[0].parsed.services?.api).toEqual({ image: "nginx" });
    expect(result.issues).toEqual([]);
  });

  it("returns documentFactory that produces a parsed Document", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(file, "services:\n  api:\n    image: nginx\n", "utf8");
    const result = await resolveIncludes(file);
    const doc = result.files[0].documentFactory();
    expect(doc.contents).toBeDefined();
  });

  it("source field equals the original file contents", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    const src = "name: demo\nservices:\n  api:\n    image: x\n";
    await writeFile(file, src, "utf8");
    const result = await resolveIncludes(file);
    expect(result.files[0].source).toBe(src);
  });
});

describe("resolveIncludes — include chain", () => {
  it("returns included files in DFS post-order (entry last)", async () => {
    const dir = await makeDir();
    const childPath = join(dir, "child.yml");
    const entryPath = join(dir, "compose.yml");
    await writeFile(
      childPath,
      "services:\n  db:\n    image: postgres\n",
      "utf8",
    );
    await writeFile(
      entryPath,
      "include:\n  - ./child.yml\nservices:\n  api:\n    image: nginx\n",
      "utf8",
    );
    const result = await resolveIncludes(entryPath);
    expect(result.files.map((f) => f.file)).toEqual([childPath, entryPath]);
    expect(result.issues).toEqual([]);
  });

  it("accepts long-form include entries (object with `path`)", async () => {
    const dir = await makeDir();
    const childPath = join(dir, "child.yml");
    const entryPath = join(dir, "compose.yml");
    await writeFile(
      childPath,
      "services:\n  db:\n    image: postgres\n",
      "utf8",
    );
    await writeFile(
      entryPath,
      "include:\n  - path: ./child.yml\nservices:\n  api:\n    image: nginx\n",
      "utf8",
    );
    const result = await resolveIncludes(entryPath);
    expect(result.files).toHaveLength(2);
    expect(result.issues).toEqual([]);
  });

  it("a list of paths in one include loads every file, later ones as overrides", async () => {
    const dir = await makeDir();
    const child1 = join(dir, "child1.yml");
    const child2 = join(dir, "child2.yml");
    const entry = join(dir, "compose.yml");
    await writeFile(child1, "services:\n  c1:\n    image: x\n", "utf8");
    await writeFile(child2, "services:\n  c2:\n    image: y\n", "utf8");
    await writeFile(
      entry,
      `include:\n  - path:\n      - ./child1.yml\n      - ./child2.yml\nservices:\n  api:\n    image: nginx\n`,
      "utf8",
    );
    const result = await resolveIncludes(entry);
    expect(result.files.map((f) => f.file)).toEqual([child1, child2, entry]);
    expect(result.project).toEqual([result.files[2]]);
    expect(result.project[0].includes).toEqual([result.files.slice(0, 2)]);
  });
});

describe("resolveIncludes — error paths", () => {
  it("hard-throws when entry file is missing", async () => {
    const dir = await makeDir();
    const missing = join(dir, "does-not-exist.yml");
    await expect(resolveIncludes(missing)).rejects.toThrow();
  });

  it("missing included file → loader-warning, not throw", async () => {
    const dir = await makeDir();
    const entry = join(dir, "compose.yml");
    await writeFile(
      entry,
      "include:\n  - ./missing.yml\nservices:\n  api:\n    image: nginx\n",
      "utf8",
    );
    const result = await resolveIncludes(entry);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]).toMatchObject({
      kind: "loader-warning",
      source: "compose",
      code: "include-read-error",
    });
    // Entry still loaded.
    expect(result.files.map((f) => f.file)).toEqual([entry]);
  });

  it("malformed include entry (no path field) → loader-warning", async () => {
    const dir = await makeDir();
    const entry = join(dir, "compose.yml");
    await writeFile(
      entry,
      "include:\n  - { foo: bar }\nservices:\n  api:\n    image: nginx\n",
      "utf8",
    );
    const result = await resolveIncludes(entry);
    expect(
      result.issues.some((i) => "code" in i && i.code === "include-malformed"),
    ).toBe(true);
  });

  it("cycle detection: A → B → A → loader-warning, no infinite recursion", async () => {
    const dir = await makeDir();
    const a = join(dir, "a.yml");
    const b = join(dir, "b.yml");
    await writeFile(
      a,
      "include:\n  - ./b.yml\nservices:\n  ax:\n    image: x\n",
      "utf8",
    );
    await writeFile(
      b,
      "include:\n  - ./a.yml\nservices:\n  bx:\n    image: y\n",
      "utf8",
    );
    const result = await resolveIncludes(a);
    expect(
      result.issues.some((i) => "code" in i && i.code === "include-cycle"),
    ).toBe(true);
  });

  it("duplicate include (diamond) is loaded only once", async () => {
    const dir = await makeDir();
    const shared = join(dir, "shared.yml");
    const left = join(dir, "left.yml");
    const right = join(dir, "right.yml");
    const entry = join(dir, "compose.yml");
    await writeFile(shared, "services:\n  s:\n    image: x\n", "utf8");
    await writeFile(
      left,
      "include:\n  - ./shared.yml\nservices:\n  l:\n    image: x\n",
      "utf8",
    );
    await writeFile(
      right,
      "include:\n  - ./shared.yml\nservices:\n  r:\n    image: x\n",
      "utf8",
    );
    await writeFile(
      entry,
      "include:\n  - ./left.yml\n  - ./right.yml\nservices:\n  api:\n    image: nginx\n",
      "utf8",
    );
    const result = await resolveIncludes(entry);
    // `shared` should appear exactly once.
    const sharedCount = result.files.filter((f) => f.file === shared).length;
    expect(sharedCount).toBe(1);
  });
});

describe("resolveIncludes — YAML errors and merge keys", () => {
  it("throws YamlParseError for a broken entry file", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(
      file,
      "services:\n  api:\n    image: a\n   depends_on: [db]\n",
      "utf8",
    );
    const error = await resolveIncludes(file).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(YamlParseError);
    expect((error as Error).message).toContain(`${file}:4:`);
  });

  it("throws YamlParseError for a broken included file", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(file, "include:\n  - ./db.yml\nservices: {}\n", "utf8");
    await writeFile(join(dir, "db.yml"), "services: [\n", "utf8");
    await expect(resolveIncludes(file)).rejects.toBeInstanceOf(YamlParseError);
  });

  it("applies `<<: *anchor` so merged depends_on reach the model", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(
      file,
      [
        "x-common: &common",
        "  depends_on:",
        "    db:",
        "      condition: service_started",
        "services:",
        "  api:",
        "    <<: *common",
        "    image: api:1",
        "  db:",
        "    image: postgres:16",
      ].join("\n"),
      "utf8",
    );
    const { model } = await load(file);
    const [relation] = model.elements.api.relations;
    expect(relation.to).toBe("db");
    // Located inside the anchor definition (the `db:` entry's value),
    // where the dependency is actually written.
    expect(relation.sourceLocation?.file).toBe(file);
    expect(relation.sourceLocation?.start.line).toBe(4);
  });

  it("locates the items of a depends_on list", async () => {
    const file = join(await makeDir(), "compose.yml");
    const source = [
      "x-common: &common",
      "  depends_on: [mq]",
      "services:",
      "  api:",
      "    depends_on:",
      "      - db # main",
      '      - "web"',
      "  web: { <<: *common }",
      "  db: {}",
      "  mq: {}",
    ].join("\n");
    await writeFile(file, source, "utf8");
    const { model } = await load(file);
    const written = (name: string) =>
      model.elements[name].relations.map(({ to, sourceLocation: at }) => [
        to,
        at?.start.line,
        at && source.slice(at.start.offset, at.end.offset),
      ]);
    expect(written("api")).toEqual([
      ["db", 6, "db"],
      ["web", 7, '"web"'],
    ]);
    expect(written("web")).toEqual([["mq", 2, "mq"]]);
  });
});

describe("pathKey", () => {
  it("lower-cases on win32 only", () => {
    expect(pathKey("C:/Repo/DB.yml", "win32")).toBe("c:/repo/db.yml");
    expect(pathKey("/repo/DB.yml", "linux")).toBe("/repo/DB.yml");
  });

  it("dedupes case-variant includes on win32", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    await writeFile(
      file,
      "include:\n  - ./db.yml\n  - ./DB.yml\nservices: {}\n",
      "utf8",
    );
    await writeFile(join(dir, "db.yml"), "services: {db: {image: x}}\n");
    await writeFile(join(dir, "DB.yml"), "services: {db: {image: x}}\n");
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const result = await resolveIncludes(file);
      expect(result.files).toHaveLength(2);
      expect(result.issues).toEqual([]);
    } finally {
      if (platform) Object.defineProperty(process, "platform", platform);
    }
  });
});

describe("resolveIncludes — unreadable root", () => {
  it("a root file that cannot be read is a tool error, not an empty model", async () => {
    const dir = await makeDir();
    await expect(resolveIncludes(join(dir, "missing.yml"))).rejects.toThrow(
      /ENOENT/,
    );
  });

  it("a YAML alias bomb in the root file fails instead of loading nothing", async () => {
    const dir = await makeDir();
    const file = join(dir, "compose.yml");
    const lines = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
    for (let i = 1; i < 12; i++) {
      const prev = String.fromCodePoint(96 + i);
      const cur = String.fromCodePoint(97 + i);
      const refs = Array.from({ length: 10 }, () => "*" + prev).join(", ");
      lines.push(`${cur}: &${cur} [${refs}]`);
    }
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");
    await expect(resolveIncludes(file)).rejects.toThrow();
  });
});
