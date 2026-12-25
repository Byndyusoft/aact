import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { fc, test } from "@fast-check/vitest";
import { dirname, join } from "pathe";

import { load } from "../../../src/formats/compose/load";
import type { ComposeLoadOptions } from "../../../src/formats/compose/types";

const loadFiles = async (
  files: Readonly<Record<string, string>>,
  options?: ComposeLoadOptions,
) => {
  const dir = await mkdtemp(join(tmpdir(), "aact-compose-multi-"));
  for (const [name, source] of Object.entries(files)) {
    await mkdir(dirname(join(dir, name)), { recursive: true });
    await writeFile(join(dir, name), source, "utf8");
  }
  const { model, issues } = await load(join(dir, "compose.yaml"), options);
  return {
    dir,
    model,
    names: Object.keys(model.elements).toSorted(),
    targets: (name: string) =>
      model.elements[name].relations.map((r) => r.to).toSorted(),
    codes: issues.map((i) => ("code" in i ? i.code : i.kind)),
  };
};

describe("compose paths are relative to the project directory", () => {
  it("in an include with `project_directory`", async () => {
    const { model, targets, names, codes } = await loadFiles({
      "compose.yaml": `include:
  - { path: infra/compose.yaml, project_directory: . }
services: { web: { image: web } }`,
      "infra/compose.yaml": `include: [infra/db.yaml]
services:
  api: { extends: { file: infra/base.yaml, service: base } }`,
      "infra/db.yaml": "services: { db: { image: postgres } }",
      // An extended file has its own directory.
      "infra/base.yaml": `services:
  base:
    extends: { file: more/root.yaml, service: root }
    env_file: base.env`,
      "infra/base.env": "DB_URL=postgres://db/x",
      "infra/more/root.yaml": `services: { root: { image: "base:1" } }`,
    });
    expect(codes).toEqual([]);
    expect(names).toEqual(["api", "db", "web"]);
    expect(model.elements.api.technology).toBe("base:1");
    expect(targets("api")).toEqual(["db"]);
  });

  it("in an override file", async () => {
    const { model, names, codes } = await loadFiles(
      {
        "compose.yaml": "services: { web: { image: web } }",
        "deploy/prod.yaml": `include: [deploy/extra.yaml]
services:
  api: { extends: { file: deploy/base.yaml, service: base } }`,
        "deploy/extra.yaml": "services: { extra: { image: redis } }",
        "deploy/base.yaml": `services: { base: { image: "base:1" } }`,
      },
      { overrides: ["deploy/prod.yaml"] },
    );
    expect(codes).toEqual([]);
    expect(names).toEqual(["api", "extra", "web"]);
    expect(model.elements.api.technology).toBe("base:1");
  });

  it("in the later files of one include entry", async () => {
    const { model, codes } = await loadFiles({
      "compose.yaml": "include: [{ path: [a/x.yaml, b/y.yaml] }]",
      "a/x.yaml": "services: { x: { image: x } }",
      "a/base.yaml": "services: { base: { image: from-a } }",
      "b/y.yaml": `services:
  y: { extends: { file: base.yaml, service: base } }`,
      "b/base.yaml": "services: { base: { image: from-b } }",
    });
    expect(codes).toEqual([]);
    expect(model.elements.y.technology).toBe("from-a");
  });

  it("but not when an included file is also extended", async () => {
    const { targets, codes } = await loadFiles({
      "compose.yaml": `include:
  - { path: sub/x.yaml, project_directory: sub/deep }
services:
  api: { extends: { file: sub/x.yaml, service: x } }
  a: { image: a }
  b: { image: b }`,
      "sub/x.yaml": "services: { x: { image: x, env_file: x.env } }",
      "sub/x.env": "A_URL=http://a",
      "sub/deep/x.env": "B_URL=http://b",
    });
    expect(codes).toEqual([]);
    expect(targets("api")).toEqual(["a"]);
    expect(targets("x")).toEqual(["b"]);
  });
});

const BASE = `services:
  api:
    image: api:1
    depends_on: [db]
    labels: { aact.tags: base }
    environment: { CACHE: "redis://cache:6379" }
  db: { image: postgres }
  cache: { image: redis }
  queue: { image: rabbitmq }
`;
const OVERRIDE = `services:
  api:
    depends_on: [queue]
    environment: ["CACHE=disabled"]
    labels: ["aact.description=dev"]
  debug: { image: adminer, links: ["db:database"] }
`;

describe("compose overrides", () => {
  it("merges each file over the previous one like `docker compose -f a -f b`", async () => {
    const { model, targets, names, codes } = await loadFiles(
      { "compose.yaml": BASE, "dev.yaml": OVERRIDE },
      { overrides: ["dev.yaml"] },
    );
    expect(codes).toEqual([]);
    expect(names).toEqual(["api", "cache", "db", "debug", "queue"]);
    expect(model.elements.api).toMatchObject({
      technology: "api:1",
      description: "dev",
      tags: ["base"],
    });
    expect(targets("api")).toEqual(["db", "queue"]);
    expect(targets("debug")).toEqual(["db"]);
  });

  it("merges a list of paths in one include entry the same way", async () => {
    const { targets } = await loadFiles({
      "compose.yaml": "include:\n  - path: [base.yaml, dev.yaml]\n",
      "base.yaml": BASE,
      "dev.yaml": OVERRIDE,
    });
    expect(targets("api")).toEqual(["db", "queue"]);
  });

  it("applies `!reset` and `!override` across files", async () => {
    const { targets } = await loadFiles(
      {
        "compose.yaml": BASE,
        "dev.yaml":
          "services:\n  api:\n    depends_on: !override [queue]\n    environment: !reset {}\n",
      },
      { overrides: ["dev.yaml"] },
    );
    expect(targets("api")).toEqual(["queue"]);
  });

  it("merges the attributes of a models entry", async () => {
    const files = {
      "compose.yaml": `include: [inc.yaml]
services: { api: { image: x } }
models:
  own: { model: ai/own, context_size: 10 }
  both: { context_size: 20 }
  over: { model: ai/over }
  gone: { model: ai/gone }`,
      "inc.yaml": `services: { i: { image: i } }
models:
  both: { model: ai/inc }
  over: { model: ai/lost }
  inc: { model: ai/only }`,
      "o.yaml": `models:
  own: { context_size: 20 }
  over: !override { model: ai/new }
  inc:
  gone: { model: !reset null }`,
    };
    const descriptions = async (options?: ComposeLoadOptions) => {
      const { model } = await loadFiles(files, options);
      return ["own", "both", "over", "inc", "gone"].map(
        (name) => model.elements[name].description,
      );
    };
    expect(await descriptions()).toEqual([
      "ai/own",
      "ai/inc",
      "ai/over",
      "ai/only",
      "ai/gone",
    ]);
    expect(await descriptions({ overrides: ["o.yaml"] })).toEqual([
      "ai/own",
      "ai/inc",
      "ai/new",
      "ai/only",
      "",
    ]);
  });

  it("fails when an override file is missing", async () => {
    await expect(
      loadFiles({ "compose.yaml": BASE }, { overrides: ["nope.yaml"] }),
    ).rejects.toThrow(/nope\.yaml/);
  });

  it("notes a compose.override.yaml that was not merged, until told", async () => {
    const files = { "compose.yaml": BASE, "compose.override.yaml": OVERRIDE };
    expect((await loadFiles(files)).codes).toEqual(["override-not-loaded"]);
    expect((await loadFiles(files, { overrides: [] })).codes).toEqual([]);
  });
});

describe("compose profiles", () => {
  const files = {
    "compose.yaml": `services:
  api: { image: api }
  adminer: { image: adminer, profiles: [dev] }
  k6: { image: k6, profiles: [load, ci] }
`,
  };

  it.each([
    [undefined, ["adminer", "api", "k6"]],
    [[], ["api"]],
    [["dev"], ["adminer", "api"]],
    [
      ["ci", "dev"],
      ["adminer", "api", "k6"],
    ],
    [["*"], ["adminer", "api", "k6"]],
  ])("profiles: %j", async (profiles, expected) => {
    const { names } = await loadFiles(files, { profiles });
    expect(names).toEqual(expected);
  });
});

describe("compose relations from environment and links", () => {
  const files = {
    "compose.yaml": `services:
  api:
    image: api
    container_name: shop-api
    depends_on: [db]
    environment:
      DATABASE_URL: \${DATABASE_URL:-postgres://db:5432/x}
      BROKERS: kafka-1:9092,events:9092
      SELF_URL: http://shop-api:8080
      STRIPE_URL: https://api.stripe.com
      CORS_ORIGIN: http://web:3000
      RETRIES: 3
      EMPTY:
  web:
    image: web
    environment: ["API_URL=http://shop-api:8080", "PASSED_THROUGH"]
  db:
    image: postgres
    labels: { aact.element: ordersDb }
  kafka-1: { image: kafka }
  kafka-2:
    image: kafka
    networks: { default: { aliases: [events] } }
  hidden: { image: x, labels: { aact.skip: "true" } }
  probe: { image: probe, environment: { HIDDEN_HOST: hidden } }
`,
  };

  it("reads the dependencies of a provider service, too", async () => {
    const { model, targets } = await loadFiles({
      "compose.yaml": `services:
  tunnel:
    provider: { type: awesomecloud }
    depends_on: [api]
    links: [db]
    environment: { Q_URL: "amqp://queue:5672" }
    models: [llm]
  api: { image: api }
  db: { image: postgres }
  queue: { image: rabbitmq }
models: { llm: { model: ai/x } }`,
    });
    expect(model.elements.tunnel).toMatchObject({
      kind: "System",
      external: true,
      technology: "awesomecloud",
    });
    expect(targets("tunnel")).toEqual(["api", "db", "llm", "queue"]);
  });

  it("adds a relation per service, once, by any name it answers to", async () => {
    const { targets, codes, model } = await loadFiles(files);
    expect(codes).toEqual([]);
    expect(targets("api")).toEqual(["kafka-1", "kafka-2", "ordersDb"]);
    expect(targets("web")).toEqual(["api"]);
    expect(targets("probe")).toEqual([]);
    expect(model.elements.web.relations[0].sourceLocation?.start.line).toBe(16);
  });

  test.prop([fc.option(fc.boolean(), { nil: undefined })])(
    "envRelations turns it off, depends_on stays",
    async (envRelations) => {
      const { targets } = await loadFiles(files, { envRelations });
      expect(targets("api")).toEqual(
        envRelations === false
          ? ["ordersDb"]
          : ["kafka-1", "kafka-2", "ordersDb"],
      );
    },
  );
});
