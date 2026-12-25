import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";

import { load } from "../../../src/formats/compose/load";
import type { ComposeLoadOptions } from "../../../src/formats/compose/types";
import type { ModelIssue } from "../../../src/model";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-env-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const loadFiles = async (
  files: Record<string, string>,
  options?: ComposeLoadOptions,
) => {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
  const { model, issues } = await load(path.join(dir, "compose.yaml"), options);
  const targets = (name: string): string[] =>
    (model.elements[name]?.relations ?? []).map((r) => r.to);
  return { model, issues, targets };
};

const messages = (issues: readonly ModelIssue[]): string[] =>
  issues.map((i) =>
    i.kind === "loader-warning" ? `${i.code}: ${i.message}` : i.kind,
  );

const STORES = `
  db: { image: "postgres:16" }
  cache: { image: "redis:7" }
  queue: { image: "rabbitmq:4" }
`;

describe("compose .env", () => {
  it("fills in ${NAME} anywhere in the file", async () => {
    const { model, targets } = await loadFiles({
      ".env": "IMAGE=postgres\nTAG=16\nSTORE=db\n",
      "compose.yaml": `services:
  db: { image: "$IMAGE:\${TAG}" }
  api:
    image: api
    environment: { DATABASE_URL: "postgres://\${STORE}:5432/app" }`,
    });
    expect(model.elements.db).toMatchObject({ kind: "ContainerDb" });
    expect(model.elements.db?.technology).toContain("16");
    expect(targets("api")).toEqual(["db"]);
  });

  it.each<Record<string, string>>([{}, { ".env": "UNRELATED=1" }])(
    "applies defaults and dollar escapes in every value, with env files %j",
    async (env) => {
      const { model, issues, targets } = await loadFiles({
        ...env,
        "inc/i.yaml": "services: { inc: { image: x } }",
        "base.yaml": `services: { base: { image: "base:1" } }`,
        "d.env": "DB_HOST=inc\n",
        "compose.yaml": `name: \${PROJECT:-shop}
include: ["\${INC:-inc/i.yaml}"]
services:
  api:
    extends: { file: "\${B:-base.yaml}", service: base }
    env_file: "\${EF-d.env}"
    depends_on: ["\${DEP:-mail}"]
    environment: { CACHE_URL: "redis://cache-host:6379" }
    labels:
      aact.technology: "\${TECH:-Go}"
      aact.description: "Costs $$5, not \${PRICE} or $\${PRICE}"
  redis: { image: redis, container_name: "\${CN:-cache-host}" }
  mail:
    image: mail
    env_file: { path: no.env, required: "\${CI:-false}" }`,
      });
      expect(issues).toEqual([]);
      expect(model.workspace?.name).toBe("shop");
      expect(model.elements.api).toMatchObject({
        technology: "Go",
        // Unset and without a default: the reference stays.
        description: "Costs $5, not ${PRICE} or ${PRICE}",
      });
      expect(targets("api")).toEqual(["mail", "redis", "inc"]);
    },
  );

  it("interpolates a value once", async () => {
    const { model, targets } = await loadFiles({
      ".env": "LITERAL='${X:-db}'\nESCAPED=$$\n",
      "api.env": "B_HOST='${X:-db}'\nC_HOST=$${X:-db}\n",
      "compose.yaml": `services:${STORES}
  api:
    image: "api:$\${X:-1}"
    env_file: api.env
    environment: { A_HOST: "$\${X:-db}", D_HOST: "$LITERAL" }
    labels: { aact.description: "$LITERAL $ESCAPED{X}" }`,
    });
    expect(targets("api")).toEqual([]);
    expect(model.elements.api).toMatchObject({
      technology: "api:${X:-1}",
      description: "${X:-db} ${X}",
    });
  });

  it("does not take variables from the shell", async () => {
    vi.stubEnv("AACT_TEST_STORE", "db");
    const { targets } = await loadFiles({
      "compose.yaml": `services:${STORES}
  api:
    image: api
    environment: { DB_HOST: "\${AACT_TEST_STORE:-cache}" }`,
    });
    vi.unstubAllEnvs();
    expect(targets("api")).toEqual(["cache"]);
  });

  it("reads the files of `envFiles` instead, later ones on top", async () => {
    const files = {
      ".env": "STORE=db",
      ".env.example": "STORE=cache\nQUEUE=queue",
      "local.env": "STORE=queue",
      "compose.yaml": `services:${STORES}
  api:
    image: api
    environment: { STORE_HOST: "$STORE" }`,
    };
    const example = await loadFiles(files, { envFiles: [".env.example"] });
    expect(example.targets("api")).toEqual(["cache"]);
    const both = await loadFiles(files, {
      envFiles: [".env.example", "local.env"],
    });
    expect(both.targets("api")).toEqual(["queue"]);
    const none = await loadFiles(files, { envFiles: [] });
    expect(none.targets("api")).toEqual([]);
    const missing = await loadFiles(files, { envFiles: ["nope.env"] });
    expect(messages(missing.issues).join("\n")).toMatch(
      /env-file-not-read: .*nope\.env/u,
    );
  });

  it("gives an included project its own variables under the parent's", async () => {
    const { targets } = await loadFiles({
      ".env": "A=db",
      "sub/.env": "A=cache\nB=cache",
      "other.env": "C=queue",
      "compose.yaml": `include:
  - sub/one.yaml
  - path: sub/two.yaml
    env_file: other.env
services:${STORES}`,
      "sub/one.yaml": `services:
  one: { image: x, environment: { A_HOST: "$A", B_HOST: "$B" } }`,
      "sub/two.yaml": `services:
  two: { image: x, environment: { B_HOST: "$B", C_HOST: "$C" } }`,
    });
    expect(targets("one")).toEqual(["db", "cache"]);
    expect(targets("two")).toEqual(["queue"]);
  });
});

describe("compose env_file", () => {
  it("draws relations from it, under `environment`", async () => {
    const { model, targets } = await loadFiles({
      "api.env": "DB_HOST=db\nCACHE_HOST=cache\n",
      "extra.env": "QUEUE_URL=amqp://user:s3cret@queue:5672\nDB_HOST=nowhere\n",
      "compose.yaml": `services:${STORES}
  api:
    image: api
    env_file: [api.env, extra.env]
    environment: { CACHE_HOST: localhost }`,
    });
    expect(targets("api")).toEqual(["queue"]);
    expect(
      model.elements.api?.relations[0]?.sourceLocation?.start,
    ).toMatchObject({ line: 8, col: 5 });
    expect(JSON.stringify(model)).not.toContain("s3cret");
  });

  it("reads the long form", async () => {
    const { targets, issues } = await loadFiles({
      "raw.env": `CACHE_HOST=cache\nDB_HOST="db"`,
      "compose.yaml": `services:${STORES}
  api:
    image: api
    env_file:
      - { path: raw.env, format: raw }
      - { path: local.env, required: false }`,
    });
    expect(targets("api")).toContain("cache");
    expect(issues).toEqual([]);
  });

  it("appends files along `extends`, each relative to its own file", async () => {
    const { targets } = await loadFiles({
      ".env": "STORE=cache",
      "base/base.env": "DB_HOST=db",
      "own.env": "CACHE_HOST=${STORE}",
      "base/base.yaml": `services:
  base: { image: x, env_file: base.env }`,
      "compose.yaml": `services:${STORES}
  api:
    extends: { file: base/base.yaml, service: base }
    env_file: own.env`,
    });
    expect(targets("api").sort()).toEqual(["cache", "db"]);
  });

  it("reports a missing file once, and malformed lines without quoting them", async () => {
    const { issues } = await loadFiles({
      "bad.env": "A=1\n?PASSWORD hunter2\n",
      "compose.yaml": `services:
  a: { image: x, env_file: [gone.env, bad.env] }
  b: { image: x, env_file: gone.env }`,
    });
    const text = messages(issues).join("\n");
    expect(issues).toHaveLength(2);
    expect(text).toMatch(/env-file-malformed: .*bad\.env": line 2 /u);
    expect(text).toMatch(/env-file-not-read: .*gone\.env".*used by a, b/u);
    expect(text).not.toContain("hunter2");
  });

  it("is not read when relations from the environment are off", async () => {
    const { issues, targets } = await loadFiles(
      {
        "compose.yaml": `services:${STORES}
  api: { image: x, env_file: gone.env }`,
      },
      { envRelations: false },
    );
    expect(issues).toEqual([]);
    expect(targets("api")).toEqual([]);
  });
});
