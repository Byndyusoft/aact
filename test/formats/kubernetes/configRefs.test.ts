import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import { load } from "../../../src/formats/kubernetes/load";

const workload = (
  name: string,
  container = "{ name: c, image: app }",
  extra = "",
) => `apiVersion: apps/v1
kind: Deployment
metadata: { name: ${name}, namespace: shop${extra} }
spec:
  template:
    metadata: { labels: { app: ${name} } }
    spec:
      containers:
        - ${container}
---
apiVersion: v1
kind: Service
metadata: { name: ${name}-svc, namespace: shop }
spec: { selector: { app: ${name} } }
`;

const config = (kind: string, name: string, body: string, ns = "shop") =>
  `apiVersion: v1\nkind: ${kind}\nmetadata: { name: ${name}, namespace: ${ns} }\n${body}\n`;

const loadDocs = async (...docs: string[]) => {
  const dir = await mkdtemp(join(tmpdir(), "aact-k8s-config-"));
  const file = join(dir, "app.yaml");
  await writeFile(file, docs.join("---\n"), "utf8");
  const { model, issues } = await load(file);
  return {
    model,
    issues,
    targets: (name: string) =>
      model.elements[name].relations.map((r) => r.to).toSorted(),
  };
};

const TARGETS = [workload("db"), workload("kafka"), workload("billing")];

describe("kubernetes relations through ConfigMap and Secret", () => {
  it("reads envFrom", async () => {
    const { targets, issues } = await loadDocs(
      workload(
        "api",
        "{ name: c, image: app, envFrom: [{ configMapRef: { name: cfg }, prefix: APP_ }, { secretRef: { name: sec } }] }",
      ),
      config("ConfigMap", "cfg", 'data: { BROKERS: "kafka-svc:9092" }'),
      config(
        "Secret",
        "sec",
        `data: { DB: ${Buffer.from("postgres://u:p@db-svc:5432/x").toString("base64")} }\nstringData: { BILLING_HOST: billing-svc }`,
      ),
      ...TARGETS,
    );
    expect(issues).toEqual([]);
    expect(targets("api")).toEqual(["billing", "db", "kafka"]);
  });

  it("reads single keys", async () => {
    const { targets } = await loadDocs(
      workload(
        "api",
        "{ name: c, image: app, env: [{ name: DB_HOST, valueFrom: { secretKeyRef: { name: sec, key: host } } }, { name: Q, valueFrom: { configMapKeyRef: { name: cfg, key: q } } }, { name: X, valueFrom: { configMapKeyRef: { name: cfg, key: nope } } }] }",
      ),
      config(
        "ConfigMap",
        "cfg",
        'data: { q: "kafka-svc:9092", other: "http://billing-svc" }',
      ),
      config("Secret", "sec", "stringData: { host: db-svc }"),
      ...TARGETS,
    );
    expect(targets("api")).toEqual(["db", "kafka"]);
  });

  it("expands $(NAME) from the variables before it", async () => {
    const env = [
      `{ name: NS, value: shop }`,
      `{ name: DB_URL, value: "postgres://db-svc.$(NS).svc:$(PORT)/x" }`,
      `{ name: Q, valueFrom: { configMapKeyRef: { name: cfg, key: q } } }`,
      `{ name: BROKERS, value: "$(Q):9092" }`,
      // Escaped, further down the list, not in the manifests.
      `{ name: A_URL, value: "http://$$(BILL)" }`,
      `{ name: B_URL, value: "http://$(BILL)" }`,
      `{ name: BILL, value: billing-svc }`,
      `{ name: GONE, valueFrom: { fieldRef: { fieldPath: x } } }`,
      `{ name: C_URL, value: "http://billing-svc$(GONE)" }`,
    ].join(", ");
    const { targets, issues } = await loadDocs(
      workload(
        "api",
        `{ name: c, image: app, envFrom: [{ configMapRef: { name: cfg } }], env: [${env}] }`,
      ),
      config("ConfigMap", "cfg", 'data: { q: kafka-svc, PORT: "5432" }'),
      ...TARGETS,
    );
    expect(issues).toEqual([]);
    expect(targets("api")).toEqual(["db", "kafka"]);
  });

  const withEnv = (env: string, spec = "", ns = "shop") =>
    `apiVersion: v1
kind: Pod
metadata: { name: api, namespace: ${ns}, labels: { db: db-svc } }
spec: { ${spec}containers: [{ name: c, env: [${env}] }] }
`;

  it.each([
    ["metadata.namespace", "db-svc.$(X).svc", ["db"]],
    ["metadata.labels['db']", "$(X)", ["db"]],
    ["metadata.labels['no']", "db-svc$(X)", []],
    ["status.podIP", "db-svc$(X)", []],
  ])("takes %s from the manifest", async (field, host, expected) => {
    const { targets } = await loadDocs(
      withEnv(
        `{ name: X, valueFrom: { fieldRef: { fieldPath: "${field}" } } }, { name: U, value: "http://${host}:80" }`,
      ),
      ...TARGETS,
    );
    expect(targets("api")).toEqual(expected);
  });

  it("takes labels from the pod template of a workload, its name from nowhere", async () => {
    const { targets } = await loadDocs(
      workload(
        "db",
        `{ name: c, env: [{ name: A, valueFrom: { fieldRef: { fieldPath: "metadata.labels['app']" } } }, { name: N, valueFrom: { fieldRef: { fieldPath: metadata.name } } }, { name: U, value: "http://kafka-svc:80/$(A)" }, { name: V, value: "http://billing-svc$(N):80" }] }`,
      ),
      workload("kafka"),
      workload("billing"),
    );
    expect(targets("db")).toEqual(["kafka"]);
  });

  describe("$(X_SERVICE_HOST)", () => {
    const service = (name: string, extra = "", ns = "shop") =>
      `apiVersion: v1
kind: Service
metadata: { name: ${name}, namespace: ${ns} }
spec: { selector: { app: billing }, ports: [{ port: 80 }]${extra} }
`;
    const url = `{ name: U, value: "http://$(PAY_API_SERVICE_HOST):$(PAY_API_SERVICE_PORT)" }`;

    it.each([
      ["of a Service", url, "", service("pay-api"), ["billing"]],
      [
        "set by the pod itself",
        `{ name: PAY_API_SERVICE_HOST, value: db-svc }, ${url}`,
        "",
        service("pay-api"),
        ["db"],
      ],
      [
        "set by the pod to something unknown",
        `{ name: PAY_API_SERVICE_HOST, valueFrom: { fieldRef: { fieldPath: status.podIP } } }, ${url}`,
        "",
        service("pay-api"),
        [],
      ],
      ["of another namespace", url, "", service("pay-api", "", "x"), []],
      [
        "of a headless Service",
        url,
        "",
        service("pay-api", ", clusterIP: None"),
        [],
      ],
      [
        "with service links off",
        url,
        "enableServiceLinks: false, ",
        service("pay-api"),
        [],
      ],
    ])("%s", async (_, env, spec, extra, expected) => {
      const { targets } = await loadDocs(withEnv(env, spec), extra, ...TARGETS);
      expect(targets("api")).toEqual(expected);
    });
  });

  it("lets env win over envFrom and ignores another namespace", async () => {
    const { targets } = await loadDocs(
      workload(
        "api",
        "{ name: c, image: app, envFrom: [{ configMapRef: { name: cfg } }, { configMapRef: { name: other } }], env: [{ name: DB_HOST, value: billing-svc }] }",
      ),
      config("ConfigMap", "cfg", "data: { DB_HOST: db-svc }"),
      config("ConfigMap", "other", "data: { K_HOST: kafka-svc }", "elsewhere"),
      ...TARGETS,
    );
    expect(targets("api")).toEqual(["billing"]);
  });

  it("matches cluster DNS names, not public domains", async () => {
    const { targets } = await loadDocs(
      workload(
        "api",
        "{ name: c, image: app, env: [{ name: A, value: 'http://db-svc.shop:80' }, { name: B, value: 'kafka-0.kafka-svc.shop.svc.cluster.local:9092' }, { name: C_URL, value: 'https://billing-svc.example.com' }] }",
      ),
      ...TARGETS,
    );
    expect(targets("api")).toEqual(["db", "kafka"]);
  });

  it("reports an aact.kind that is not a kind", async () => {
    const { issues, model } = await loadDocs(
      workload("api", undefined, ", annotations: { aact.kind: Database }"),
    );
    expect(issues).toEqual([
      { kind: "unknown-kind", element: "api", raw: "Database" },
    ]);
    expect(model.elements.api.kind).toBe("Container");
  });
});
