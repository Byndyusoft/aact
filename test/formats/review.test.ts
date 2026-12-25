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
import { parseSource } from "../../src/formats/structurizr/parser";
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

  it("adds labels to the anchor only, not to its aliases", async () => {
    await write({
      "kustomization.yaml":
        "resources: [a.yaml]\nlabels: [{ pairs: { env: prod } }]\n",
      "a.yaml": `${workload("orders", "x")}---
apiVersion: v1
kind: Service
metadata: { name: orders-svc, namespace: x, labels: &l { app: orders } }
spec: { selector: *l }
${workload("web", "x", ', env: [{ name: A_URL, value: "http://orders-svc:80" }]')}`,
    });
    const { model } = await loadKubernetes(dir);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(["orders"]);
  });

  it.each([
    [{ a: "b" }, ["a", "b", "c"]],
    [{ a: "b", b: "a" }, ["b", "a", "c"]],
    [{ a: "b", b: "c" }, ["a", "b", "c"]],
    [{ a: "x", b: "x" }, ["x", "b", "c"]],
  ])(
    "keeps every namespace whatever they are called: %j",
    async (names, expected) => {
      const overrides: Record<string, string | undefined> = names;
      const namespace = (ns: string): string => `---
apiVersion: v1
kind: Namespace
metadata: { name: ${ns}, annotations: { aact.element: "${overrides[ns] ?? ""}" } }
`;
      const file = await write({
        "all.yaml": ["a", "b", "c"]
          .map((ns) => namespace(ns) + workload(`w${ns}`, ns))
          .join(""),
      });
      const { model, issues } = await loadKubernetes(file);
      expect(issues).toEqual([]);
      expect(model.rootBoundaryNames).toEqual(expected);
      expect(model.boundaries[expected[0]].elementNames).toEqual(["wa"]);
    },
  );

  it.each([
    ["ORIGIN", "http://web:3000", []],
    ["WEB_ORIGIN", "http://web:3000", []],
    ["WEB_REDIRECT", "http://web:3000", []],
    ["WEBHOOK_SERVICE_URL", "http://webhook-service:80", ["webhook-service"]],
    ["CALLBACK_SERVICE_HOST", "callback-service", ["callback-service"]],
    ["IMAGE_SERVICE_ADDR", "image-service:8080", ["image-service"]],
    ["POSTGRES_TAG", "postgres:16", []],
  ])("tells an address from a setting: %s=%s", (name, value, hosts) => {
    expect(hostsInEnvVar(name, value)).toEqual(hosts);
  });

  it.each([
    ["https://sentry.io", []],
    ["http://sentry.shop", ["sentry"]],
    ["http://kafka-0.kafka:9092", ["kafka"]],
    ["http://kafka-0.kafka.shop:9092", ["kafka"]],
  ])("without namespaces, reads %s", async (url, expected) => {
    const bare = (text: string): string => text.replace(", namespace: x", "");
    const file = await write({
      "all.yaml": [
        ...["sentry", "kafka"].flatMap((n) => [
          workload(n, "x"),
          service(n, "x"),
        ]),
        workload("web", "x", `, env: [{ name: A, value: "${url}" }]`),
      ]
        .map((text) => bare(text))
        .join(""),
    });
    const { model } = await loadKubernetes(file);
    expect(model.elements.web.relations.map((r) => r.to)).toEqual(expected);
  });

  it.each([
    ["api.stripe.com", []],
    ["payments.billing.svc.cluster.local", ["payments"]],
  ])("follows ExternalName %s", async (target, expected) => {
    const file = await write({
      "all.yaml": `${workload("payments", "billing")}${service("payments", "billing")}---
apiVersion: v1
kind: Service
metadata: { name: payments, namespace: shop }
spec: { type: ExternalName, externalName: ${target} }
${workload("web", "shop", ', env: [{ name: A, value: "http://payments:80" }]')}`,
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
    // Reads thousands of files before the limit stops it.
  }, 30_000);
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

  it.each([
    'b = container "B" {\n!element a {\nc = component "C"\n}\n}',
    'group "G" {\n!element a {\nc = component "C"\n}\n}',
  ])("opens a sibling from another body: %s", async (body) => {
    const { model, issues } = await dsl({
      "w.dsl": `workspace {\nmodel {\nshop = softwareSystem "Shop" {\na = container "A"\n${body}\n}\n}\n}`,
    });
    expect(issues).toEqual([]);
    expect(model.boundaries.shop.boundaryNames).toEqual(["a"]);
    expect(model.boundaries.shop.elementNames).not.toContain("a");
    expect(model.boundaries.a.elementNames).toEqual(["c"]);
  });

  it("reads variables the way they were when written", async () => {
    // Checked with structurizr-cli.
    const { model } = await dsl({
      "w.dsl": `workspace {
  !const DESC """
    Takes "big" orders
      and pays
    """
  !var P shop
  !const FULL "\${P}-api"
  !var P crm
  !var T "a"
  !var T "\${T}-b"
  model {
    s = softwareSystem "Shop \${FULL} \${T}" "\${DESC}"
    b = softwareSystem "B" {
      description """
      x \${T}
        y
      """
    }
  }
}`,
    });
    expect(model.elements.s.label).toBe("Shop shop-api a-b");
    expect(model.elements.s.description).toBe('Takes "big" orders\n  and pays');
    expect(model.elements.b.description).toBe("x a-b\n  y");
  });

  it("blames a broken JSON parent, not its child", async () => {
    await expect(
      dsl({
        "w.dsl": "workspace extends base.json {\n}\n",
        "base.json": "{ no",
      }),
    ).rejects.toThrow(
      /w\.dsl:1:\d+ extends .*base\.json, which is not valid JSON/,
    );
  });

  it("includes a directory with a very long file", async () => {
    const { model } = await dsl({
      "w.dsl":
        'workspace {\nmodel {\na = softwareSystem "A"\n!include parts\n}\n}\n',
      "parts/long.dsl": "\n".repeat(150_000),
    });
    expect(Object.keys(model.elements)).toEqual(["a"]);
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
    // Reads thousands of files before the limit stops it.
  }, 30_000);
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

describe("PlantUML preprocessor", () => {
  const puml = async (text: string) =>
    loadPuml(await write({ "w.puml": text }));

  it.each(["%lower()", "%size()", "%mod(1)", "%chr(99999999)"])(
    "loads a diagram that calls %s",
    async (call) => {
      const { model } = await puml(
        `@startuml\n!$x = ${call}\nContainer(a, "A")\n@enduml\n`,
      );
      expect(Object.keys(model.elements)).toEqual(["a"]);
    },
  );

  it.each([
    [
      '!function $rel($a, $b)\n!return "Rel(" + $a + ", " + $b + ")"\n!endfunction\n$rel("a", "b")',
      true,
    ],
    ["!$link = 'Rel(a, b)'\n$link", true],
    ['!$to = "b"\nRel(a, $to)', undefined],
    ['!function $to()\n!return "b"\n!endfunction\nRel(a, $to())', undefined],
  ])(
    "marks a relation written by a function or a variable: %s",
    async (text, generated) => {
      const { model } = await puml(
        `@startuml\nContainer(a, "A")\nContainer(b, "B")\n${text}\n@enduml\n`,
      );
      const [relation] = model.elements.a.relations;
      expect(relation.to).toBe("b");
      expect(relation.sourceLocation?.generated).toBe(generated);
    },
  );

  it("copies a very long rest of the file", async () => {
    const { model } = await puml(
      `@startuml\n!$x = 1\nContainer(a, "A")\n@enduml\n${"' note\n".repeat(150_000)}`,
    );
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });
});

describe("PlantUML includes that depend on a condition", () => {
  it.each([
    [
      "branches",
      '!$e = 1\n!if ($e == 1)\n!$f = "a.puml"\n!else\n!$f = "b.puml"\n!endif\n!include $f',
      [],
      1,
    ],
    [
      "a computed value",
      '!$f = "a.puml"\n!$f = "b" + ".puml"\n!include $f',
      [],
      1,
    ],
    [
      "defines",
      "!ifdef X\n!define F a.puml\n!else\n!define F b.puml\n!endif\n!include F",
      [],
      1,
    ],
    ["a default", '!$f = "a.puml"\n!$f ?= "b.puml"\n!include $f', ["a"], 0],
    ["a guard", "!ifndef F\n!define F a.puml\n!endif\n!include F", ["a"], 0],
    [
      "a later value",
      '!if (1)\n!$f = "a.puml"\n!else\n!$f = "b.puml"\n!endif\n!$f = "b.puml"\n!include $f',
      ["b"],
      0,
    ],
  ])("%s", async (_, text, loaded, warnings) => {
    const { model, issues } = await loadPuml(
      await write({
        "w.puml": `@startuml\n${text}\nContainer(z, "Z")\n@enduml\n`,
        "a.puml": 'Container(a, "A")\n',
        "b.puml": 'Container(b, "B")\n',
      }),
    );
    expect(Object.keys(model.elements).toSorted()).toEqual([...loaded, "z"]);
    expect(
      issues.filter((i) => "code" in i && i.code === "include-not-expanded"),
    ).toHaveLength(warnings);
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

describe("Structurizr relationships", () => {
  it.each(['r1 = -> db "Reads"', '-> "db" "Reads"', "r1 = this -> db Reads"])(
    "reads %s",
    (line) => {
      const { model, parseErrors } = parseSource(
        `workspace {
  model {
    db = softwareSystem "DB"
    web = softwareSystem "Web" {
      ${line}
    }
  }
}`,
        "w.dsl",
      );
      expect(parseErrors).toEqual([]);
      expect(model.elements.web.relations).toMatchObject([
        { to: "db", description: "Reads" },
      ]);
    },
  );
});

describe("a third review of the loaders", () => {
  const deployment = (name: string, ns: string, env = ""): string => `---
apiVersion: apps/v1
kind: Deployment
metadata: { name: ${name}, namespace: ${ns} }
spec:
  template:
    metadata: { labels: { app: ${name} } }
    spec:
      containers: [{ name: main, image: x${env} }]
`;
  const targets = async (yaml: string): Promise<string[]> => {
    const { model } = await loadKubernetes(
      path.dirname(await write({ "k/all.yaml": yaml })),
    );
    return model.elements.web.relations.map((r) => r.to);
  };

  it("finds a Service named like a pod by its full address", async () => {
    expect(
      await targets(
        deployment(
          "web",
          "shop",
          ', env: [{ name: REDIS_URL, value: "redis://redis-1.shop.svc:6379" }]',
        ) +
          deployment("redis-1", "shop") +
          "---\napiVersion: v1\nkind: Service\nmetadata: { name: redis-1, namespace: shop }\nspec: { selector: { app: redis-1 } }\n",
      ),
    ).toEqual(["redis-1"]);
  });

  it("follows ExternalName Services in any order, and out of a circle", async () => {
    const alias = (name: string, to: string): string =>
      `---\napiVersion: v1\nkind: Service\nmetadata: { name: ${name}, namespace: shop }\nspec: { type: ExternalName, externalName: ${to}.shop.svc.cluster.local }\n`;
    expect(
      await targets(
        deployment(
          "web",
          "shop",
          ', env: [{ name: DB_HOST, value: "a" }, { name: X_HOST, value: "x" }]',
        ) +
          alias("a", "b") +
          alias("b", "c") +
          alias("x", "y") +
          alias("y", "x") +
          deployment("c", "shop") +
          "---\napiVersion: v1\nkind: Service\nmetadata: { name: c, namespace: shop }\nspec: { selector: { app: c } }\n",
      ),
    ).toEqual(["c"]);
  });

  it("does not let a patch reach the prototype of every object", async () => {
    const entry = await write({
      "k/kustomization.yaml": `resources: [all.yaml]
patches:
  - target: { kind: Deployment }
    patch: |-
      - { op: add, path: /metadata/__proto__/polluted, value: "yes" }
`,
      "k/all.yaml": deployment("web", "shop"),
    });
    const { issues } = await loadKubernetes(path.dirname(entry));
    expect(issues.map((i) => "code" in i && i.code)).toContain(
      "kustomize-patch-not-applied",
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("names a YAML alias that contains itself", async () => {
    const entry = await write({
      "k/kustomization.yaml": "resources: [all.yaml]\n",
      "k/all.yaml":
        "apiVersion: apps/v1\nkind: Deployment\nmetadata: &m\n  name: web\n  annotations: *m\n",
    });
    await expect(loadKubernetes(path.dirname(entry))).rejects.toThrow(
      /alias refers to the block it is in/,
    );
  });

  it("forgets the base of includes after !undef", async () => {
    const { model } = await loadPuml(
      await write({
        "w.puml":
          '@startuml\n!define lib https://example.com\n!undef lib\n!include lib/a.puml\nContainer(b, "B")\n@enduml\n',
        "lib/a.puml": 'Container(a, "A")\n',
      }),
    );
    expect(Object.keys(model.elements).toSorted()).toEqual(["a", "b"]);
  });

  const dsl = async (text: string) => loadDsl(await write({ "w.dsl": text }));

  it("takes quoted ends of a relationship", async () => {
    const { model } = await dsl(`workspace {
  model {
    archetypes {
      https = -> {
        technology "HTTPS"
      }
    }
    a = softwareSystem "A"
    b = softwareSystem "B"
    a --https-> "b" "one"
    "b" -> a "two"
  }
}`);
    expect(model.elements.a.relations[0]).toMatchObject({
      to: "b",
      technology: "HTTPS",
    });
    expect(model.elements.b.relations[0]).toMatchObject({ to: "a" });
  });

  it("puts a value into a text block as Structurizr does", async () => {
    const { model } = await dsl(`workspace {
  !const X """
    l1 "q"
      l2
    """
  model {
    b = softwareSystem "B" """
        \${X}
          tail \\"z\\"
        """
  }
}`);
    expect(model.elements.b.description).toBe('l1 "q"\n  l2\n  tail "z"');
  });

  it("stops a variable that doubles itself", async () => {
    const doubled = '!var A "${A}${A}"\n'.repeat(40);
    const { model } = await dsl(
      `workspace {\n!var A "xx"\n${doubled}model {\n a = softwareSystem "A"\n}\n}`,
    );
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });
});
