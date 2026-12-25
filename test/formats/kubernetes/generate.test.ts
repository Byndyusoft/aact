import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";
import { parseAllDocuments } from "yaml";

import { generate } from "../../../src/formats/kubernetes/generate";
import { load } from "../../../src/formats/kubernetes/load";
import type { ElementSpec } from "../../helpers/makeModel";
import { makeModel } from "../../helpers/makeModel";

const gen = (elements: ElementSpec[]) => generate(makeModel({ elements }));

const docsOf = (content: string): Record<string, any>[] =>
  parseAllDocuments(content).map((d) => d.toJSON());

const fileFor = (out: ReturnType<typeof generate>, name: string) =>
  out.files.find((f) => f.path === `${name}.yaml`)!;

describe("kubernetes generate — real manifests", () => {
  it("emits nothing for an empty model", () => {
    expect(generate(makeModel({})).files).toEqual([]);
  });

  it("emits a Deployment + Service for a Container (apps/v1)", () => {
    const out = gen([
      { name: "orders-api", kind: "Container", technology: "Node.js" },
    ]);
    const [dep, svc] = docsOf(fileFor(out, "orders-api").content);
    expect(dep.apiVersion).toBe("apps/v1");
    expect(dep.kind).toBe("Deployment");
    expect(dep.metadata.name).toBe("orders-api");
    expect(dep.metadata.annotations["aact.kind"]).toBe("Container");
    expect(dep.metadata.annotations["aact.technology"]).toBe("Node.js");
    expect(dep.spec.template.spec.containers[0].ports[0].containerPort).toBe(
      8080,
    );
    expect(svc.apiVersion).toBe("v1");
    expect(svc.kind).toBe("Service");
    expect(svc.metadata.name).toBe("orders-api-svc");
    expect(svc.spec.selector.app).toBe("orders-api");
  });

  it("emits a StatefulSet with a DB image for ContainerDb", () => {
    const out = gen([
      { name: "orders-db", kind: "ContainerDb", technology: "PostgreSQL" },
    ]);
    const [sts] = docsOf(fileFor(out, "orders-db").content);
    expect(sts.kind).toBe("StatefulSet");
    expect(sts.spec.serviceName).toBe("orders-db-svc");
    expect(sts.spec.template.spec.containers[0].image).toBe("postgres:16");
    expect(sts.spec.template.spec.containers[0].ports[0].containerPort).toBe(
      5432,
    );
    expect(sts.metadata.annotations["aact.kind"]).toBe("ContainerDb");
  });

  it("uses the technology as the image when it looks like one", () => {
    const out = gen([
      { name: "api", kind: "Container", technology: "ghcr.io/shop/api:1.4" },
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].image).toBe(
      "ghcr.io/shop/api:1.4",
    );
  });

  it("turns a relation into a service-referencing env var", () => {
    const out = gen([
      { name: "api", kind: "Container", relations: [{ to: "orders-db" }] },
      { name: "orders-db", kind: "ContainerDb" },
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    const env = dep.spec.template.spec.containers[0].env;
    expect(env).toContainEqual({
      name: "ORDERS_DB_URL",
      value: expect.stringContaining("@orders-db-svc:5432"),
    });
  });

  it("points an internal relation at the target's Service DNS", () => {
    const out = gen([
      { name: "api", kind: "Container", relations: [{ to: "billing" }] },
      { name: "billing", kind: "Container" },
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toContainEqual({
      name: "BILLING_URL",
      value: "http://billing-svc:8080",
    });
  });

  it("emits Namespaces from boundaries and stamps metadata.namespace", () => {
    const out = generate(
      makeModel({
        elements: [{ name: "api", kind: "Container" }],
        boundaries: [{ name: "shop", elementNames: ["api"] }],
      }),
    );
    const ns = docsOf(
      out.files.find((f) => f.path === "_namespaces.yaml")!.content,
    );
    expect(ns[0]).toMatchObject({
      kind: "Namespace",
      metadata: { name: "shop" },
    });
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.metadata.namespace).toBe("shop");
  });

  it("skips external systems and non-deployable kinds", () => {
    const out = gen([
      { name: "api", kind: "Container" },
      { name: "ext", kind: "System", external: true },
      { name: "user", kind: "Person" },
    ]);
    expect(out.files.map((f) => f.path)).toEqual(["api.yaml"]);
  });

  it("pins an empty aact.technology so a placeholder image isn't read back as one", () => {
    const out = gen([
      { name: "api", kind: "Container" },
      { name: "db", kind: "ContainerDb" },
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].image).toBe("api:latest");
    expect(dep.metadata.annotations["aact.technology"]).toBe("");
    const [sts] = docsOf(fileFor(out, "db").content);
    expect(sts.metadata.annotations["aact.technology"]).toBe("");
  });

  it("emits an ExternalName Service for each external system a workload calls", () => {
    const out = gen([
      {
        name: "api",
        kind: "Container",
        relations: [{ to: "Pay_Gateway", technology: "HTTPS" }],
      },
      {
        name: "Pay_Gateway",
        label: "Pay Gateway",
        kind: "System",
        external: true,
        technology: "Stripe",
        description: "Card payments",
      },
      { name: "unused-ext", kind: "System", external: true },
    ]);
    expect(out.files.map((f) => f.path)).toEqual([
      "api.yaml",
      "_externals.yaml",
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toEqual([
      { name: "PAY_GATEWAY_URL", value: "https://pay-gateway" },
    ]);
    const [ext] = docsOf(fileFor(out, "_externals").content);
    expect(ext).toEqual({
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "pay-gateway",
        annotations: {
          "aact.external": "true",
          "aact.kind": "System",
          "aact.description": "Card payments",
          "aact.element": "Pay_Gateway",
          "aact.technology": "Stripe",
        },
      },
      spec: { type: "ExternalName", externalName: "pay-gateway" },
    });
  });

  it("writes no env var for a relation to an element it doesn't emit", () => {
    const out = gen([
      {
        name: "api",
        kind: "Container",
        relations: [{ to: "user" }, { to: "core" }, { to: "missing" }],
      },
      { name: "user", kind: "Person" },
      { name: "core", kind: "System" },
    ]);
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toBeUndefined();
  });

  it("fails when an external Service name collides with a workload Service", () => {
    expect(() =>
      gen([
        {
          name: "orders",
          kind: "Container",
          relations: [{ to: "orders-svc" }],
        },
        { name: "orders-svc", kind: "System", external: true },
      ]),
    ).toThrow(/DNS-1123 name collision/);
  });

  it("preserves an underscored Model name via aact.element", () => {
    const out = gen([{ name: "orders_api", kind: "Container" }]);
    const [dep] = docsOf(fileFor(out, "orders-api").content);
    expect(dep.metadata.annotations["aact.element"]).toBe("orders_api");
  });

  it("normalizes Kubernetes resource names to DNS-1123", () => {
    const out = gen([{ name: "Orders API_V2!", kind: "Container" }]);
    const [dep, svc] = docsOf(fileFor(out, "orders-api-v2").content);
    expect(dep.metadata.name).toBe("orders-api-v2");
    expect(svc.metadata.name).toBe("orders-api-v2-svc");
    expect(dep.metadata.annotations["aact.element"]).toBe("Orders API_V2!");
  });

  it("fails explicitly when two model names normalize to one DNS-1123 name", () => {
    expect(() =>
      gen([
        { name: "orders_api", kind: "Container" },
        { name: "orders-api", kind: "Container" },
      ]),
    ).toThrow(/DNS-1123 name collision/);
  });

  it("fails explicitly when a name cannot become a DNS-1123 name", () => {
    expect(() => gen([{ name: "___", kind: "Container" }])).toThrow(
      /cannot derive a DNS-1123 name/,
    );
  });

  it("honours a custom defaultPort", () => {
    const out = generate(
      makeModel({ elements: [{ name: "api", kind: "Container" }] }),
      { defaultPort: 3000 },
    );
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].ports[0].containerPort).toBe(
      3000,
    );
  });

  it("honours a custom dbConnectionTemplate", () => {
    const out = generate(
      makeModel({
        elements: [
          { name: "api", kind: "Container", relations: [{ to: "db" }] },
          { name: "db", kind: "ContainerDb" },
        ],
      }),
      { dbConnectionTemplate: "mysql://root@{service}:3306/{db}" },
    );
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toContainEqual({
      name: "DB_URL",
      value: "mysql://root@db-svc:3306/db",
    });
  });
});

describe("kubernetes generate — fidelity and issues", () => {
  const writeAndLoad = async (out: ReturnType<typeof generate>) => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-k8s-gen-"));
    for (const f of out.files) {
      await writeFile(path.join(dir, f.path), f.content);
    }
    return (await load(dir)).model;
  };
  const codes = (out: ReturnType<typeof generate>) =>
    Object.fromEntries((out.issues ?? []).map((i) => [i.code, i.subjects]));

  it("pins label and link annotations the loader reads back", async () => {
    const out = gen([
      {
        name: "web",
        label: "Web App",
        kind: "Container",
        link: "https://wiki/web",
      },
      { name: "orders-api", label: "Orders API", kind: "Container" },
    ]);
    const [web] = docsOf(fileFor(out, "web").content);
    expect(web.metadata.annotations["aact.label"]).toBe("Web App");
    expect(web.metadata.annotations["aact.link"]).toBe("https://wiki/web");
    const [api] = docsOf(fileFor(out, "orders-api").content);
    expect(api.metadata.annotations["aact.label"]).toBeUndefined();
    const back = await writeAndLoad(out);
    expect(back.elements.web.label).toBe("Web App");
    expect(back.elements.web.link).toBe("https://wiki/web");
    expect(back.elements["orders-api"].label).toBe("Orders API");
  });

  it("keeps a workload named `externals` or `namespaces` apart from the bookkeeping files", () => {
    const out = generate(
      makeModel({
        elements: [
          {
            name: "externals",
            kind: "Container",
            relations: [{ to: "pay" }],
          },
          { name: "namespaces", kind: "Container" },
          { name: "pay", kind: "System", external: true },
        ],
        boundaries: [{ name: "shop", elementNames: ["externals"] }],
      }),
    );
    const paths = out.files.map((f) => f.path);
    expect(paths).toEqual([
      "_namespaces.yaml",
      "externals.yaml",
      "namespaces.yaml",
      "_externals.yaml",
    ]);
  });

  it("puts an external system where its callers resolve it", async () => {
    const out = generate(
      makeModel({
        elements: [
          { name: "api", kind: "Container", relations: [{ to: "pay" }] },
          { name: "job", kind: "Container", relations: [{ to: "pay" }] },
          { name: "pay", kind: "System", external: true },
        ],
        boundaries: [
          { name: "shop", elementNames: ["api"] },
          { name: "batch", elementNames: ["job"] },
        ],
      }),
    );
    const [ext] = docsOf(fileFor(out, "_externals").content);
    expect(ext.metadata.namespace).toBe("batch");
    const env = (name: string) =>
      docsOf(fileFor(out, name).content)[0].spec.template.spec.containers[0]
        .env;
    expect(env("job")).toEqual([{ name: "PAY_URL", value: "https://pay" }]);
    expect(env("api")).toEqual([
      { name: "PAY_URL", value: "https://pay.batch" },
    ]);
    const back = await writeAndLoad(out);
    expect(back.elements.api.relations.map((r) => r.to)).toEqual(["pay"]);
    expect(back.elements.job.relations.map((r) => r.to)).toEqual(["pay"]);
    // Loaded back, the external sits in its namespace: a fixed point.
    expect(generate(back).files).toEqual(out.files);
  });

  it("addresses a workload in another namespace by `<service>.<namespace>`", async () => {
    const out = generate(
      makeModel({
        elements: [
          {
            name: "api",
            kind: "Container",
            relations: [{ to: "billing" }, { to: "db" }, { to: "local" }],
          },
          { name: "billing", kind: "Container" },
          { name: "db", kind: "ContainerDb" },
          { name: "local", kind: "Container" },
        ],
        boundaries: [
          { name: "shop", elementNames: ["api", "local"] },
          { name: "pay", elementNames: ["billing", "db"] },
        ],
      }),
    );
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toEqual([
      { name: "BILLING_URL", value: "http://billing-svc.pay:8080" },
      {
        name: "DB_URL",
        value: "postgresql://app:secret@db-svc.pay:5432/db",
      },
      { name: "LOCAL_URL", value: "http://local-svc:8080" },
    ]);
    const back = await writeAndLoad(out);
    expect(back.elements.api.relations.map((r) => r.to).toSorted()).toEqual([
      "billing",
      "db",
      "local",
    ]);
  });

  it("deploys a Container boundary of components as one workload", async () => {
    const out = generate(
      makeModel({
        elements: [
          {
            name: "ctl",
            kind: "Component",
            relations: [{ to: "repo" }, { to: "db" }, { to: "db" }],
          },
          { name: "repo", kind: "ComponentDb", relations: [{ to: "db" }] },
          { name: "db", kind: "ContainerDb" },
          {
            name: "web",
            kind: "Container",
            relations: [{ to: "ctl", description: "calls" }],
          },
        ],
        boundaries: [
          { name: "shop", boundaryNames: ["api"], elementNames: ["db", "web"] },
          {
            name: "api",
            label: "Orders API",
            kind: "Container",
            elementNames: ["ctl", "repo"],
          },
        ],
        rootBoundaryNames: ["shop"],
      }),
    );
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.metadata.namespace).toBe("shop");
    expect(dep.metadata.annotations["aact.label"]).toBe("Orders API");
    expect(dep.spec.template.spec.containers[0].env).toEqual([
      { name: "DB_URL", value: "postgresql://app:secret@db-svc:5432/db" },
    ]);
    expect(codes(out)).toEqual({
      "components-folded": ["ctl", "repo"],
      "relations-dropped": ["ctl -> repo"],
      "relation-details-dropped": ["web -> ctl"],
    });
    const back = await writeAndLoad(out);
    expect(back.elements.web.relations.map((r) => r.to)).toEqual(["api"]);
    expect(generate(back).files).toEqual(out.files);
  });

  it("keeps a Container boundary with its own workloads as a namespace", () => {
    const out = generate(
      makeModel({
        elements: [
          { name: "svc", kind: "Container" },
          { name: "c", kind: "Component" },
        ],
        boundaries: [
          { name: "box", kind: "Container", elementNames: ["svc", "c"] },
        ],
      }),
    );
    expect(out.files.map((f) => f.path)).toEqual([
      "_namespaces.yaml",
      "svc.yaml",
    ]);
    expect(codes(out)).toEqual({ "elements-dropped": ["c"] });
  });

  it("quotes what YAML 1.1 does not read as text", () => {
    const out = generate(
      makeModel({
        elements: [
          { name: "true", kind: "Container", description: "2024-01-01" },
          { name: "0b11", kind: "Container", description: "yes" },
        ],
      }),
    );
    expect(fileFor(out, "true").content).toContain(
      'aact.description: "2024-01-01"',
    );
    const { content } = fileFor(out, "0b11");
    expect(content).toContain('aact.description: "yes"');
    expect(content).toContain('app: "0b11"');
  });

  it("reports everything it leaves out", () => {
    const out = generate(
      makeModel({
        elements: [
          { name: "user", kind: "Person", relations: [{ to: "api" }] },
          { name: "core", kind: "System" },
          { name: "unused", kind: "System", external: true },
          {
            name: "api",
            kind: "Container",
            relations: [
              { to: "core" },
              { to: "db", technology: "SQL" },
              { to: "db", tags: ["x"] },
            ],
          },
          { name: "db", kind: "ContainerDb", link: "https://db" },
        ],
        boundaries: [{ name: "empty", elementNames: ["core"] }],
      }),
    );
    expect(codes(out)).toEqual({
      "persons-dropped": ["user"],
      "elements-dropped": ["core", "unused"],
      "relations-dropped": ["api -> core", "user -> api"],
      "relation-details-dropped": ["api -> db"],
      "boundaries-dropped": ["empty"],
    });
    expect(out.issues?.[0]).toMatchObject({
      source: "kubernetes",
      message:
        "Kubernetes has no representation for persons; not emitted: user",
    });
    const [dep] = docsOf(fileFor(out, "api").content);
    expect(dep.spec.template.spec.containers[0].env).toHaveLength(1);
  });

  it("returns no issues when everything is represented", () => {
    expect(gen([{ name: "api", kind: "Container" }]).issues).toBeUndefined();
  });
});
