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
    ["Redis Streams", "ContainerDb"],
    ["RabbitMQ Streams", "ContainerQueue"],
    ["AWS Kinesis Streams", "ContainerQueue"],
    ["Google Pub & Sub", "ContainerQueue"],
    ["Google Cloud Pub+Sub", "ContainerQueue"],
    ["Oracle DB client", "Container"],
    ["MongoDB database driver", "Container"],
    ["Redis Streams consumer", "Container"],
    ["RabbitMQ Streams client", "Container"],
  ])("%s → %s", (technology, kind) => {
    expect(inferKindFromTechnology(technology)).toBe(kind);
  });

  it("says when the DSL can't keep the two apart", () => {
    const { issues } = generateDsl(
      makeModel({
        elements: [
          { name: "api", technology: "Kafka" },
          { name: "bus", kind: "ContainerQueue", technology: "Kafka" },
          { name: "odd", kind: "ContainerQueue", tags: ["Database"] },
          { name: "comma", tags: ["x, Queue"] },
          { name: "q1", kind: "ContainerDb", label: "Orders DB" },
          { name: "q2", label: "Orders DB" },
        ],
      }),
    );
    expect(issues?.find((i) => i.code === "kinds-ambiguous")?.subjects).toEqual(
      ["api", "comma", "odd"],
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
    ["https://orders-eu-1.orders.dev", "orders", []],
  ])("%s with StatefulSet %s", async (url, set, expected) => {
    await write({ "all.yaml": manifest(url, set) });
    const { model } = await loadKubernetes(dir);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(expected);
  });
});

describe("Kubernetes pods that are not in the manifests", () => {
  it.each([
    ["kafka.strimzi.io/v1beta2", "Kafka", "main-broker-0.main-kafka-brokers"],
    ["apps.kruise.io/v1beta1", "AdvancedStatefulSet", "main-0.orders"],
  ])("%s %s", async (apiVersion, kind, host) => {
    await write({
      "all.yaml": `
apiVersion: ${apiVersion}
kind: ${kind}
metadata: { name: main, namespace: dev }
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
spec: { template: { metadata: { labels: { app: web } }, spec: { containers: [{ name: a, image: web, env: [{ name: X_URL, value: "${host}.dev:9092" }] }] } } }
`,
    });
    const { model } = await loadKubernetes(dir);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(["main"]);
  });
});

describe("Kubernetes pods of an operator's cluster", () => {
  it.each([
    ["http://eu-1.orders.dev:80", []],
    ["http://orders-server-0.orders-nodes.dev:80", []],
    ["http://orders-server-0.orders.dev:80", ["orders"]],
  ])("without a namespace, reads %s", async (url, expected) => {
    await write({
      "all.yaml": `
apiVersion: rabbitmq.com/v1beta1
kind: RabbitmqCluster
metadata: { name: orders }
spec: {}
---
apiVersion: apps/v1
kind: Deployment
metadata: { name: web }
spec: { template: { metadata: { labels: { app: web } }, spec: { containers: [{ name: a, image: web, env: [{ name: X_URL, value: "${url}" }] }] } } }
`,
    });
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

// Expected values are what `docker compose config` prints.
describe("Compose tags reach only the files an override lies over", () => {
  const load = async (
    files: Record<string, string>,
    overrides: string[] = [],
  ): Promise<string[]> => {
    const { model, issues } = await loadCompose(await write(files), {
      overrides,
    });
    expect(issues).toEqual([]);
    return Object.keys(model.elements).toSorted();
  };
  const OTHER = `services:
  mail: { image: mail, models: [big] }
models:
  big: { model: ai/big }
`;

  it("not a file that is only included", async () => {
    expect(
      await load({
        "compose.yaml":
          "include: [other.yaml]\nservices:\n  mail: !reset null\n  api: { image: api }\nmodels:\n  big: !reset null\n",
        "other.yaml": OTHER,
      }),
    ).toEqual(["api", "big", "mail"]);
  });

  it("not another `include` entry", async () => {
    expect(
      await load({
        "compose.yaml":
          "include:\n  - other.yaml\n  - path: [base.yaml, o.yaml]\n",
        "other.yaml": OTHER,
        "base.yaml": "services:\n  api: { image: api }\n",
        "o.yaml":
          "services:\n  mail: !reset null\nmodels:\n  big: !reset null\n",
      }),
    ).toEqual(["api", "big", "mail"]);
  });

  it.each(["!override", "!reset"])(
    "not what the override includes itself: %s",
    async (tag) => {
      const files = {
        "o.yaml": `include: [other.yaml]\nservices: ${tag}\n  web: { image: web }\nmodels: ${tag}\n  small: { model: ai/small }\n`,
        "other.yaml": OTHER,
        "base.yaml": "services:\n  old: { image: old }\n",
      };
      const expected =
        tag === "!reset" ? ["big", "mail"] : ["big", "mail", "small", "web"];
      expect(
        await load(
          { "compose.yaml": "services:\n  api: { image: api }\n", ...files },
          ["o.yaml"],
        ),
      ).toEqual(expected);
      expect(
        await load({
          "compose.yaml": "include:\n  - path: [base.yaml, o.yaml]\n",
          ...files,
        }),
      ).toEqual(expected);
    },
  );
});

// Expected values are what `docker compose config` prints (v5.1.2).
describe("Compose service in several files", () => {
  const load = async (
    files: Record<string, string>,
    overrides: string[] = [],
  ) => {
    const { model, issues } = await loadCompose(await write(files), {
      overrides,
    });
    expect(issues).toEqual([]);
    return Object.fromEntries(
      Object.values(model.elements).map((e) => [
        e.name,
        [e.technology, ...e.relations.map((r) => r.to)],
      ]),
    );
  };

  it("lies over the one it includes", async () => {
    expect(
      await load({
        "compose.yaml":
          "include: [i.yaml]\nservices:\n  api: { image: two }\n  job: !override { image: two }\n  cut: { depends_on: !reset null }\n",
        "i.yaml": `services:
  api: { image: one, depends_on: [db] }
  job: { image: one, depends_on: [db] }
  cut: { image: one, depends_on: [db] }
  db: { image: x }
`,
      }),
    ).toEqual({
      api: ["two", "db"],
      job: ["two", "db"],
      cut: ["one"],
      db: ["x"],
    });
  });

  it("takes the first of two includes", async () => {
    expect(
      await load({
        "compose.yaml": "include: [i.yaml, { path: [j.yaml, k.yaml] }]\n",
        "i.yaml": "services: { api: { image: first }, db: { image: x } }\n",
        "j.yaml": "services: { api: { image: base } }\n",
        "k.yaml": "services: { api: { image: over, depends_on: [db] } }\n",
      }),
    ).toEqual({ api: ["first", "db"], db: ["x"] });
  });

  it("belongs to both files that include it", async () => {
    expect(
      await load(
        {
          "compose.yaml":
            "include: [shared.yaml]\nservices: { old: { image: o } }\n",
          "o.yaml":
            "include: [shared.yaml]\nservices: !override { web: { image: w } }\n",
          "shared.yaml": "services: { mail: { image: m } }\n",
        },
        ["o.yaml"],
      ),
    ).toEqual({ mail: ["m"], web: ["w"] });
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

  it("reports a cycle Compose would refuse", () => {
    const { issues } = generateCompose(
      parseSource(
        `workspace {
  model {
    s = softwareSystem "S" {
      a = container "A" { a1 = component "a1"
        a2 = component "a2" }
      b = container "B" { b1 = component "b1"
        b2 = component "b2" }
      c = container "C"
    }
    a1 -> b1 "x"
    b2 -> a2 "y"
    c -> a1 "z"
  }
}`,
        "w.dsl",
      ).model,
    );
    expect(
      issues?.find((i) => i.code === "dependency-cycle")?.subjects,
    ).toEqual(["a", "b"]);
  });
});
