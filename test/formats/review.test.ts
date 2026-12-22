import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { hostsInEnvVar } from "../../src/formats/_shared/envRefs";
import { load as loadCompose } from "../../src/formats/compose/load";
import { generate as generateKubernetes } from "../../src/formats/kubernetes/generate";
import { load as loadKubernetes } from "../../src/formats/kubernetes/load";
import { load as loadPuml } from "../../src/formats/plantuml/load";
import { generate as generateDsl } from "../../src/formats/structurizr/generate";
import { load as loadDsl } from "../../src/formats/structurizr/load";
import { makeModel } from "../helpers/makeModel";

// Found by an independent review of loaders and generators.

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-format-review-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const write = async (files: Record<string, string>): Promise<string> => {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), text);
  }
  return path.join(dir, Object.keys(files)[0]);
};

describe("Kubernetes", () => {
  it("reads back relations to services named like settings", async () => {
    const names = ["image_service", "webhook_gateway", "tag_db", "orders"];
    const model = makeModel({
      elements: [
        ...names.map((name) => ({ name })),
        { name: "web", relations: names.map((to) => ({ to })) },
      ],
    });
    const { files } = generateKubernetes(model);
    await write(Object.fromEntries(files.map((f) => [f.path, f.content])));
    const loaded = await loadKubernetes(dir);
    const web = Object.values(loaded.model.elements).find(
      (e) => e.name === "web",
    )!;
    expect(web.relations).toHaveLength(4);
  });

  it("still leaves out who may call and which image runs", () => {
    expect(hostsInEnvVar("CORS_ORIGINS", "http://web:3000")).toEqual([]);
    expect(hostsInEnvVar("POSTGRES_IMAGE", "postgres:16")).toEqual([]);
    expect(hostsInEnvVar("WEBHOOK_URL_ALLOWED", "http://webhook:80")).toEqual(
      [],
    );
  });

  const workload = (name: string, ns: string, env = ""): string => `---
apiVersion: apps/v1
kind: Deployment
metadata: { name: ${name}, namespace: ${ns} }
spec:
  template:
    metadata: { labels: { app: ${name.replace(/^.*-/, "")} } }
    spec:
      containers: [{ name: main, image: x${env} }]
`;
  const service = (name: string, ns: string): string => `---
apiVersion: v1
kind: Service
metadata: { name: ${name}, namespace: ${ns} }
spec: { selector: { app: ${name} } }
`;

  it.each([
    ["postgres://db.orders.svc.cluster.local:5432/x", ["orders-db"]],
    ["postgres://db.billing:5432/x", ["billing-db"]],
    ["postgres://db:5432/x", ["orders-db"]],
    ["http://only:80", ["billing-only"]],
    ["http://only.orders:80", []],
  ])("looks a Service up in its namespace: %s", async (url, expected) => {
    const file = await write({
      "all.yaml": [
        workload("orders-db", "orders"),
        workload("billing-db", "billing"),
        workload("billing-only", "billing"),
        service("db", "orders"),
        service("db", "billing"),
        service("only", "billing"),
        workload("web", "orders", `, env: [{ name: A_URL, value: "${url}" }]`),
      ].join(""),
    });
    const { model } = await loadKubernetes(file);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(expected);
  });

  it("names the file of a broken patch", async () => {
    await write({
      "kustomization.yaml":
        "resources: [a.yaml]\npatches: [{ path: p.yaml }]\n",
      "a.yaml": workload("web", "x"),
      "p.yaml": "a: [\n",
    });
    await expect(loadKubernetes(dir)).rejects.toThrow(/p\.yaml/);
  });

  it("stops a kustomization that doubles on every level", async () => {
    const files: Record<string, string> = {
      "l0/kustomization.yaml": "resources: []\n",
    };
    for (let i = 1; i <= 20; i++) {
      files[`l${i}/kustomization.yaml`] =
        `resources: [../l${i - 1}, ../m${i}]\n`;
      files[`m${i}/kustomization.yaml`] = `resources: [../l${i - 1}]\n`;
    }
    files["kustomization.yaml"] = "resources: [l20]\n";
    await write(files);
    await expect(loadKubernetes(dir)).rejects.toThrow(/repeatedly/);
  });
});

describe("Structurizr", () => {
  const dsl = async (files: Record<string, string>) =>
    loadDsl(await write(files));

  it("keeps the parent's scope and variables when a child changes them", async () => {
    const { model, issues } = await dsl({
      "child.dsl": `workspace extends base.dsl {
  !identifiers hierarchical
  !var ENV "child"
  model {
    crm = softwareSystem "CRM \${ENV}" {
      web = container "Web"
    }
    api -> crm.web "notifies"
  }
}`,
      "base.dsl": `workspace {
  !var ENV "base"
  model {
    shop = softwareSystem "Shop \\
\${ENV}" {
      api = container "API \${ENV}"
    }
  }
}`,
    });
    expect(issues).toEqual([]);
    expect(model.elements.api.label).toBe("API base");
    expect(model.elements.api.relations[0].to).toBe("crm.web");
    expect(model.boundaries.crm.label).toBe("CRM child");
  });

  it("takes keywords as identifiers and writes them back", async () => {
    const names = [
      "model",
      "views",
      "description",
      "tags",
      "url",
      "properties",
      "perspectives",
      "workspace",
      "configuration",
      "technology",
      "name",
      "deploymentNode",
      "this",
    ];
    const model = makeModel({
      elements: names.map((name, i) => ({
        name,
        relations: [{ to: names[(i + 1) % names.length] }],
      })),
    });
    const [file] = generateDsl(model).files;
    const loaded = await dsl({ "w.dsl": file.content });
    expect(loaded.issues).toEqual([]);
    const expected = names.map((n) => (n === "this" ? "_this" : n));
    expect(Object.keys(loaded.model.elements).toSorted()).toEqual(
      expected.toSorted(),
    );
    for (const element of Object.values(loaded.model.elements)) {
      expect(element.relations).toHaveLength(1);
    }
  });

  it("keeps databases, queues and perspectives through generate", async () => {
    const model = makeModel({
      elements: [
        { name: "orders", kind: "ContainerDb" },
        { name: "ledger", kind: "ContainerDb", technology: "PostgreSQL" },
        { name: "events", kind: "ContainerQueue" },
        {
          name: "api",
          properties: {
            "perspective.Data privacy": "no PII",
            "perspective.Data privacy.value": "high",
          },
        },
      ],
    } as never);
    const [file] = generateDsl(model).files;
    const { elements } = (await dsl({ "w.dsl": file.content })).model;
    expect(elements.orders.kind).toBe("ContainerDb");
    expect(elements.ledger.tags).toEqual([]);
    expect(elements.events.kind).toBe("ContainerQueue");
    expect(elements.api.properties).toMatchObject({
      "perspective.Data privacy": "no PII",
    });
  });

  it("reads a text block in an element", async () => {
    const { model } = await dsl({
      "w.dsl":
        'workspace {\nmodel {\na = softwareSystem "A" {\ndescription """\nline one\n"""\n}\n}\n}',
    });
    expect(model.elements.a.description).toContain("line one");
  });

  it.each([
    ['  a = softwareSystem "A" {', /3:26 `\{` opened here is never closed/],
    ['a = softwareSytem "A"', /3:5 Unknown keyword `softwareSytem`/],
    ['softwareSytem "A"', /3:1 Unknown keyword `softwareSytem`/],
    ['a = softwareSystem "A" {\ntags\n}', /Unexpected `\}`/],
  ])("explains a syntax error: %s", async (body, message) => {
    const error = await dsl({
      "w.dsl": `workspace {\nmodel {\n${body}\n}\n}`,
    }).catch((error_: Error) => error_.message);
    expect(error).toMatch(message);
    expect(error).not.toContain("Token sequences");
  });

  it("stops includes that double on every level", async () => {
    const files: Record<string, string> = {
      "w.dsl": "workspace {\nmodel {\n!include f0.dsl\n}\n}\n",
      "f20.dsl": "\n",
    };
    for (let i = 0; i < 20; i++) {
      files[`f${i}.dsl`] = `!include f${i + 1}.dsl\n!include f${i + 1}.dsl\n`;
    }
    await expect(dsl(files)).rejects.toThrow(/repeatedly/);
  });
});

describe("Compose", () => {
  const files = (z: string) => ({
    "compose.yaml":
      "services:\n  a: { image: x }\n  z: { image: old, depends_on: [a] }\n",
    "o.yaml": `services:\n  z: ${z}\n`,
  });

  it("drops a service an override resets", async () => {
    const { model } = await loadCompose(await write(files("!reset null")), {
      overrides: ["o.yaml"],
    });
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });

  it("replaces a service an override overrides", async () => {
    const { model } = await loadCompose(
      await write(files("!override { image: new }")),
      { overrides: ["o.yaml"] },
    );
    expect(model.elements.z.relations).toEqual([]);
  });
});

describe("PlantUML includes", () => {
  it.each([
    ["a variable", '!$file = "part.puml"\n!include $file', true],
    [
      "a computed path",
      '!$d = "pa"\n!$file = $d + "rt.puml"\n!include $file',
      false,
    ],
    [
      "a branch not taken",
      '!if (1 == 2)\n!include %string("part.puml")\n!endif',
      undefined,
    ],
  ])("%s", async (_, text, isLoaded) => {
    const { model, issues } = await loadPuml(
      await write({
        "w.puml": `@startuml\n${text}\nContainer(b, "B")\n@enduml\n`,
        "part.puml": 'Container(a, "A")\n',
      }),
    );
    expect("a" in model.elements).toBe(isLoaded === true);
    const notes = issues.filter(
      (i) => "code" in i && i.code === "include-not-expanded",
    );
    expect(notes).toHaveLength(isLoaded === false ? 1 : 0);
  });
});
