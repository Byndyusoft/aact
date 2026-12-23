import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import YAML from "yaml";

import { inferKindFromTechnology } from "../../src/formats/_shared/kindHeuristics";
import { generate as generateCompose } from "../../src/formats/compose/generate";
import { load as loadCompose } from "../../src/formats/compose/load";
import { load as loadKubernetes } from "../../src/formats/kubernetes/load";
import { generate as generateDsl } from "../../src/formats/structurizr/generate";
import { parseSource } from "../../src/formats/structurizr/parser";
import { makeModel } from "../helpers/makeModel";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-leftovers-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const write = async (files: Record<string, string>): Promise<string> => {
  for (const [name, text] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), text);
  }
  return path.join(dir, Object.keys(files)[0]);
};

describe("a store and what talks to one", () => {
  it.each([
    ["PostgreSQL client", "Container"],
    ["Java, Kafka consumer", "Container"],
    ["Kafka Streams", "Container"],
    ["PostgreSQL 16", "ContainerDb"],
    ["PostgreSQL, client side", "ContainerDb"],
    ["Google Pub/Sub", "ContainerQueue"],
    ["Apache Kafka", "ContainerQueue"],
  ])("%s → %s", (technology, kind) => {
    expect(inferKindFromTechnology(technology)).toBe(kind);
  });

  it("says when the DSL can't keep the two apart", () => {
    const { issues } = generateDsl(
      makeModel({
        elements: [
          { name: "api", technology: "Kafka" },
          { name: "bus", kind: "ContainerQueue", technology: "Kafka" },
        ],
      }),
    );
    expect(issues?.find((i) => i.code === "kinds-ambiguous")?.subjects).toEqual(
      ["api"],
    );
  });
});

describe("Kubernetes pod addresses", () => {
  const manifest = (url: string, set: string): string => `
apiVersion: apps/v1
kind: StatefulSet
metadata: { name: ${set}, namespace: dev }
spec: { template: { metadata: { labels: { app: x } }, spec: { containers: [{ name: a, image: x }] } } }
---
apiVersion: v1
kind: Service
metadata: { name: orders, namespace: dev }
spec: { selector: { app: x } }
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: web, namespace: dev }
spec: { template: { metadata: { labels: { app: web } }, spec: { containers: [{ name: a, image: web, env: [{ name: API_URL, value: "${url}" }] }] } } }
`;

  it.each([
    ["https://eu-1.orders.dev", "orders", []],
    ["http://orders-1.orders.dev:80", "orders", ["orders"]],
    ["http://eu-1.orders.dev:80", "eu", ["eu"]],
    ["http://eu-1.orders.dev.svc:80", "orders", ["orders"]],
  ])("%s with StatefulSet %s", async (url, set, expected) => {
    await write({ "all.yaml": manifest(url, set) });
    const { model } = await loadKubernetes(dir);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(expected);
  });
});

describe("Compose `!override` / `!reset` of a whole section", () => {
  const BASE = `services:
  api: { image: api, models: [small] }
  old: { image: old }
models:
  small: { model: ai/small }
  big: { model: ai/big }
`;
  const names = async (override: string): Promise<string[]> => {
    const file = await write({ "compose.yaml": BASE, "o.yaml": override });
    const { model, issues } = await loadCompose(file, {
      overrides: ["o.yaml"],
    });
    expect(issues).toEqual([]);
    return Object.keys(model.elements).toSorted();
  };

  it.each([
    ["services: !override\n  web: { image: web }\n", ["big", "small", "web"]],
    ["services: !reset null\nmodels: !reset null\n", []],
    [
      "models: !override\n  small: { model: ai/other }\n",
      ["api", "old", "small"],
    ],
    ["models:\n  big: !reset null\n", ["api", "old", "small"]],
    [
      "services:\n  web: { image: web }\n",
      ["api", "big", "old", "small", "web"],
    ],
  ])("%j", async (override, expected) => {
    expect(await names(override)).toEqual(expected);
  });

  it("stays within one `include` entry", async () => {
    const file = await write({
      "compose.yaml":
        "include:\n  - other.yaml\n  - path: [base.yaml, o.yaml]\n",
      "other.yaml": "services:\n  mail: { image: mail }\n",
      "base.yaml": "services:\n  old: { image: old }\n",
      "o.yaml": "services: !override\n  web: { image: web }\n",
    });
    const { model } = await loadCompose(file);
    expect(Object.keys(model.elements).toSorted()).toEqual(["mail", "web"]);
  });
});

describe("Compose generate — a container with contents", () => {
  const { model } = parseSource(
    `workspace {
  model {
    shop = softwareSystem "Shop" {
      api = container "API" "" "Node.js" { ctl = component "Controller" }
      db = container "DB" "" "PostgreSQL" { users = component "users"
        orders = component "orders" }
      web = container "Web"
    }
    web -> ctl "Calls"
    ctl -> users "Reads"
    ctl -> orders "Reads"
    users -> orders "References"
  }
}`,
    "w.dsl",
  );

  it("is one service with the relations of its components", async () => {
    const { files, issues } = generateCompose(model);
    const { services } = YAML.parse(files[0].content) as {
      services: Record<string, { depends_on?: string[] }>;
    };
    expect(Object.keys(services)).toEqual(["api", "db", "web"]);
    expect(services.api.depends_on).toEqual(["db"]);
    expect(services.web.depends_on).toEqual(["api"]);
    const subjects = (code: string) =>
      issues?.find((i) => i.code === code)?.subjects;
    expect(subjects("components-folded")).toEqual(["ctl", "orders", "users"]);
    expect(subjects("boundaries-dropped")).toEqual(["shop"]);

    const file = await write({ "compose.yml": files[0].content });
    const loaded = await loadCompose(file);
    expect(loaded.model.elements.db.kind).toBe("ContainerDb");
    expect(generateCompose(loaded.model).files[0].content).toBe(
      files[0].content,
    );
  });
});
