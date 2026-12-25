import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { dirname, join } from "pathe";

import { YamlParseError } from "../../../src/formats/_shared/yamlSourceMap";
import { load } from "../../../src/formats/compose/load";
import type { ComposeLoadOptions } from "../../../src/formats/compose/types";

const loadFiles = async (
  files: Readonly<Record<string, string>>,
  options?: ComposeLoadOptions,
) => {
  const dir = await mkdtemp(join(tmpdir(), "aact-compose-extends-"));
  for (const [name, source] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), source, "utf8");
  }
  const result = await load(join(dir, "compose.yaml"), options);
  const targets = (name: string) =>
    result.model.elements[name].relations.map((r) => r.to).toSorted();
  const codes = result.issues.map((i) => ("code" in i ? i.code : i.kind));
  return { ...result, dir, targets, codes };
};

/** Expected values below match `docker compose config` (v5.1.2). */
describe("compose extends — merge", () => {
  it("merges labels and depends_on across list and mapping forms", async () => {
    const { model, targets, issues } = await loadFiles({
      "compose.yaml": `services:
  base:
    image: node:22
    labels: { aact.tags: base, aact.description: from base }
    depends_on: [db]
  api:
    extends: { service: base }
    labels: ["aact.tags=api"]
    depends_on: { cache: { condition: service_started } }
  db: { image: postgres }
  cache: { image: redis }
`,
    });
    expect(issues).toEqual([]);
    expect(model.elements.api).toMatchObject({
      technology: "node:22",
      tags: ["api"],
      description: "from base",
    });
    expect(targets("api")).toEqual(["cache", "db"]);
    expect(targets("base")).toEqual(["db"]);
  });

  it("accepts the short form and keeps base values for empty attributes", async () => {
    const { model, targets, issues } = await loadFiles({
      "compose.yaml": `services:
  api:
    extends: base
    image:
    depends_on:
  base: { image: "node:22", depends_on: [db] }
  db: { image: postgres }
`,
    });
    expect(issues).toEqual([]);
    expect(model.elements.api.technology).toBe("node:22");
    expect(targets("api")).toEqual(["db"]);
  });

  it("follows a chain through files, each path relative to its own file", async () => {
    const { model, targets, issues } = await loadFiles({
      "compose.yaml": `services:
  worker: { extends: { file: sub/common.yaml, service: job } }
  db: { image: postgres }
  cache: { image: redis }
`,
      "sub/common.yaml": `services:
  job:
    extends: { file: deeper.yaml, service: deep }
    depends_on: [db]
  unused: { image: u }
`,
      "sub/deeper.yaml":
        "services: { deep: { image: go, depends_on: [cache] } }",
    });
    expect(issues).toEqual([]);
    expect(targets("worker")).toEqual(["cache", "db"]);
    expect(model.elements.worker.technology).toBe("go");
    // A base in another file is not a service of this project.
    expect(Object.keys(model.elements)).toEqual(["cache", "db", "worker"]);
  });

  it("merges models in both forms and provider settings", async () => {
    const { model, targets } = await loadFiles({
      "compose.yaml": `services:
  m: { image: x, models: [llm] }
  n: { extends: m, models: { llm2: { endpoint_var: URL } } }
  p: { provider: { type: aws, options: { type: x } } }
  q: { extends: p, provider: { type: gcp } }
models: { llm: { model: ai/x }, llm2: { model: ai/y } }
`,
    });
    expect(targets("n")).toEqual(["llm", "llm2"]);
    expect(model.elements.p.technology).toBe("aws");
    expect(model.elements.q.technology).toBe("gcp");
  });

  it("applies !reset and !override", async () => {
    const { model, targets } = await loadFiles({
      "compose.yaml": `services:
  base:
    image: node:22
    labels: { aact.tags: base, aact.description: from base }
    depends_on: { db: {}, cache: {} }
  dropped:
    extends: base
    image: !reset null
    build: .
    depends_on: !reset []
    labels: !override { aact.tags: own }
  one:
    extends: base
    depends_on: { cache: !reset null }
    labels: { aact.description: !reset null }
  db: { image: postgres }
  cache: { image: redis }
`,
    });
    const { dropped, one } = model.elements;
    expect(dropped.technology).toBeUndefined();
    expect(dropped.tags).toEqual(["own"]);
    expect(dropped.description).toBe("");
    expect(targets("dropped")).toEqual([]);
    expect(targets("one")).toEqual(["db"]);
    expect(one.description).toBe("");
  });

  it("points an inherited dependency at the line in the base", async () => {
    const { model, dir } = await loadFiles({
      "compose.yaml": `services:
  api: { extends: { file: common.yaml, service: base } }
  db: { image: postgres }
`,
      "common.yaml": `services:
  base:
    image: node
    depends_on:
      db: { condition: service_started }
`,
    });
    const { api } = model.elements;
    expect(api.sourceLocation?.file).toBe(join(dir, "compose.yaml"));
    expect(api.relations[0].sourceLocation).toMatchObject({
      file: join(dir, "common.yaml"),
      start: { line: 5 },
    });
  });
});

describe("compose extends — labels of the base itself", () => {
  const files = (prefix: string) => ({
    "compose.yaml": `services:
  base:
    image: node
    labels: { ${prefix}.element: template, ${prefix}.label: Template, ${prefix}.skip: "true", ${prefix}.tags: shared }
  api: { extends: base }
`,
  });

  it.each([undefined, "acme"])(
    "does not inherit element, label and skip (prefix %s)",
    async (prefix) => {
      const { model } = await loadFiles(
        files(prefix ?? "aact"),
        prefix === undefined ? {} : { labels: { prefix } },
      );
      expect(Object.keys(model.elements)).toEqual(["api"]);
      expect(model.elements.api).toMatchObject({
        label: "API",
        tags: ["shared"],
      });
    },
  );
});

describe("compose extends — broken references", () => {
  it.each([
    ["extends-service-not-found", "extends: nope"],
    ["extends-service-not-found", "extends: fromInclude"],
    ["extends-read-error", "extends: { file: no.yaml, service: x }"],
    ["extends-malformed", "extends: { file: other.yaml }"],
    ["extends-malformed", "extends: [base]"],
    ["extends-malformed", "extends: { service: x, file: 1 }"],
    ["extends-cycle", "extends: api"],
  ])("%s: `%s` keeps the service", async (code, line) => {
    const { model, codes } = await loadFiles({
      "compose.yaml": `include: [other.yaml]
services:
  api: { image: node, ${line} }
`,
      "other.yaml": "services: { fromInclude: { image: x } }",
    });
    expect(codes).toEqual([code]);
    expect(model.elements.api.technology).toBe("node");
  });

  it("reads an included file again with its own variables", async () => {
    const { model, codes } = await loadFiles({
      "compose.yaml": `include: [{ path: base.yaml, env_file: base.env }]
services:
  api: { extends: { file: base.yaml, service: base } }
`,
      "base.yaml": `services:
  base:
    image: "\${IMG:-redis}"
    extends: nope
    environment: [DB_HOST]
  db: { image: postgres }
`,
      "base.env": "IMG=node\nDB_HOST=db",
    });
    const { base, api } = model.elements;
    expect([base.technology, api.technology]).toEqual(["node", "redis"]);
    expect(base.relations.map((r) => r.to)).toEqual(["db"]);
    expect(api.relations).toEqual([]);
    // The problem of the base is reported once.
    expect(codes).toEqual(["extends-service-not-found"]);
  });

  it("reports a longer cycle and keeps both services", async () => {
    const { model, issues } = await loadFiles({
      "compose.yaml": `services:
  a: { image: x, extends: b }
  b: { image: y, extends: a }
`,
    });
    expect(Object.keys(model.elements)).toEqual(["a", "b"]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      message: expect.stringContaining("a → b → a") as string,
    });
  });

  it("fails on a base file that does not parse", async () => {
    await expect(
      loadFiles({
        "compose.yaml":
          "services: { api: { extends: { file: bad.yaml, service: x } } }",
        "bad.yaml": "services: { x: ",
      }),
    ).rejects.toThrow(YamlParseError);
  });
});
