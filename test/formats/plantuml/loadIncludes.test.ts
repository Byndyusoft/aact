import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { load } from "../../../src/formats/plantuml/load";
import { canSymlink } from "../../helpers/canSymlink";

describe("PlantUML load — include handling", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "aact-puml-inc-"));
  });

  const write = async (name: string, ...lines: string[]): Promise<string> => {
    const file = path.join(dir, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${lines.join("\n")}\n`, "utf8");
    return file;
  };

  const names = async (file: string): Promise<string[]> =>
    Object.keys((await load(file)).model.elements).toSorted();

  it("never resolves an !include inside a block comment", async () => {
    const file = await write(
      "main.puml",
      "@startuml",
      "/'",
      "!include old/legacy.puml",
      "'/",
      'Container(b, "B")',
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toEqual(["b"]);
    expect(result.issues).toEqual([]);
  });

  it("warns instead of failing on a missing include inside an !if", async () => {
    const file = await write(
      "main.puml",
      "@startuml",
      "!ifndef CI_BUILD",
      "!include local-overrides.puml",
      "!endif",
      'Container(a, "A")',
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toEqual(["a"]);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        code: "include-not-found",
        message: expect.stringMatching(/local-overrides\.puml/),
      }),
    );
  });

  it("says nothing about a missing include in a branch not taken", async () => {
    const file = await write(
      "main.puml",
      "@startuml",
      "!ifdef LOCAL_DEV",
      "!include local-overrides.puml",
      "!include https://example.com/shared.puml",
      "!endif",
      'Container(a, "A")',
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toEqual(["a"]);
    expect(result.issues).toEqual([]);
  });

  it("inlines the include of the branch that is taken", async () => {
    await write("dev.puml", 'Container(dev, "Dev")');
    await write("prod.puml", 'Container(prod, "Prod")');
    const file = await write(
      "main.puml",
      "@startuml",
      '!$env = "prod"',
      '!if ($env == "dev")',
      "!include_once dev.puml",
      "!include_once prod.puml",
      "!else",
      "!include_once prod.puml",
      "!endif",
      "@enduml",
    );
    expect(await names(file)).toEqual(["prod"]);
  });

  it("accepts files that include each other behind a guard", async () => {
    await write(
      "a.puml",
      "!ifndef A_DONE",
      "!define A_DONE",
      "!include b.puml",
      'Container(a, "A")',
      "!endif",
    );
    await write(
      "b.puml",
      "!ifndef B_DONE",
      "!define B_DONE",
      "!include a.puml",
      'Container(b, "B")',
      "!endif",
    );
    const file = await write(
      "main.puml",
      "@startuml",
      "!include a.puml",
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toEqual(["a", "b"]);
    expect(result.issues).toEqual([]);
  });

  it("never fails on a missing include in an !else branch", async () => {
    await write("vendor/lib.puml", 'Container(v, "V")');
    const file = await write(
      "main.puml",
      "@startuml",
      '!if %getenv("OFFLINE") == "1"',
      "!include vendor/lib.puml",
      "!else",
      "!include missing.puml",
      "!endif",
      'Container(b, "B")',
      "@enduml",
    );
    expect(await names(file)).toEqual(["b", "v"]);
  });

  it("drops the @startuml / @enduml wrapper of an included file", async () => {
    await write("lib.puml", "@startuml", 'Container(core, "Core")', "@enduml");
    const file = await write(
      "main.puml",
      "@startuml",
      "!include lib.puml",
      'Container(m, "M")',
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "core",
      "m",
    ]);
    const core = result.model.elements.core.sourceLocation!;
    expect(core.file).toBe(path.join(dir, "lib.puml"));
    expect(core.start.line).toBe(2);
  });

  it("selects a diagram with !N or !ID", async () => {
    await write(
      "parts.puml",
      "@startuml",
      'Container(p0, "P0")',
      "@enduml",
      "@startuml(id=second)",
      'Container(p1, "P1")',
      "@enduml",
    );
    const byIndex = await write(
      "a.puml",
      "@startuml",
      "!include parts.puml!1",
      "@enduml",
    );
    const byId = await write(
      "b.puml",
      "@startuml",
      "!include parts.puml!second",
      "@enduml",
    );
    expect(await names(byIndex)).toEqual(["p1"]);
    expect(await names(byId)).toEqual(["p1"]);
  });

  it("includes !startsub sections with !includesub", async () => {
    await write(
      "lib.puml",
      "@startuml",
      "!startsub CORE",
      'Container(core, "Core")',
      "!endsub",
      'Container(other, "Other")',
      "!startsub CORE",
      'Container(core2, "Core 2")',
      "!endsub",
      "@enduml",
    );
    const file = await write(
      "main.puml",
      "@startuml",
      "!includesub lib.puml!CORE",
      'Container(m, "M")',
      "@enduml",
    );
    expect(await names(file)).toEqual(["core", "core2", "m"]);
  });

  it("warns when a selector names nothing", async () => {
    await write("lib.puml", 'Container(x, "X")');
    await write("diag.puml", "@startuml", 'Container(y, "Y")', "@enduml");
    const file = await write(
      "main.puml",
      "@startuml",
      "!includesub lib.puml!NOPE",
      "!include lib.puml!1",
      "!include diag.puml!7",
      'Container(m, "M")',
      "@enduml",
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toEqual(["m"]);
    expect(
      result.issues.filter(
        (i) => "code" in i && i.code === "include-not-expanded",
      ),
    ).toHaveLength(3);
  });

  it("names the include when its target is a directory", async () => {
    await mkdir(path.join(dir, "sub"));
    const file = await write(
      "main.puml",
      "@startuml",
      "!include sub",
      "@enduml",
    );
    await expect(load(file)).rejects.toThrow(
      /not a regular file: .*sub, "sub" \(included from .*main\.puml:2:1\)/,
    );
  });

  it("rejects an entry point that is not a regular file", async () => {
    await expect(load(dir)).rejects.toThrow(/Not a regular file/);
  });

  it.skipIf(!canSymlink)(
    "detects a cycle through a symlinked directory",
    async () => {
      await symlink(".", path.join(dir, "loop"));
      const file = await write(
        "a.puml",
        "@startuml",
        "!include loop/a.puml",
        "@enduml",
      );
      await expect(load(file)).rejects.toThrow(/include cycle detected/);
    },
  );

  it("stops an exponential include chain with a clear error", async () => {
    for (let i = 0; i < 16; i++) {
      await write(
        `f${i}.puml`,
        `!include f${i + 1}.puml`,
        `!include f${i + 1}.puml`,
      );
    }
    await write("f16.puml", 'Container(x, "X")');
    const file = await write(
      "main.puml",
      "@startuml",
      "!include f0.puml",
      "@enduml",
    );
    await expect(load(file)).rejects.toThrow(/exceeds 10000 included files/);
  });

  it("drops preprocessor notes of a C4 stdlib copy and folds the others", async () => {
    await write(
      "vendor/C4_Fake.puml",
      '!if (%getenv("A") == "1")',
      "!endif",
      '!if (%getenv("B") == "1")',
      "!endif",
    );
    await write(
      "mine.puml",
      '!if (%getenv("M") == "1")',
      "!endif",
      '!if (%getenv("N") == "1")',
      "!endif",
    );
    const file = await write(
      "main.puml",
      "@startuml",
      "!include vendor/C4_Fake.puml",
      "!include mine.puml",
      '!if (%getenv("OWN") == "1")',
      "!endif",
      'Container(a, "A")',
      "@enduml",
    );
    const messages = (await load(file)).issues.map((i) =>
      "message" in i ? i.message : "",
    );
    expect(messages.toSorted((a, b) => b.localeCompare(a))).toEqual([
      expect.stringMatching(/^The condition `.*OWN.*` was not evaluated/),
      expect.stringMatching(
        /^2 preprocessor block\(s\) in included .*mine\.puml/,
      ),
    ]);
  });
});
