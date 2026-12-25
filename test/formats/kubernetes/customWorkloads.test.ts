import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";

import { load } from "../../../src/formats/kubernetes/load";

const loadText = async (text: string) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-k8s-custom-"));
  const file = path.join(dir, "all.yaml");
  await fs.writeFile(file, text);
  try {
    return await load(file);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};

const app = (host: string): string => `
apiVersion: apps/v1
kind: Deployment
metadata: { name: app }
spec:
  template:
    spec:
      containers: [{ name: app, image: app, env: [{ name: DEP_HOST, value: ${host} }] }]
`;

describe("kubernetes workloads of other kinds", () => {
  it("reads a custom resource with a pod template", async () => {
    const { model, issues } = await loadText(`${app("api-svc")}---
apiVersion: v1
kind: Service
metadata: { name: api-svc }
spec: { selector: { app: api } }
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata: { name: api }
spec:
  template:
    metadata: { labels: { app: api } }
    spec: { containers: [{ name: api, image: "redis:7" }] }
`);
    expect(issues).toEqual([]);
    expect(model.elements.api).toMatchObject({ kind: "ContainerDb" });
    expect(model.elements.app?.relations).toMatchObject([{ to: "api" }]);
  });

  it("reads a Knative Service, which is its own host", async () => {
    const { model } = await loadText(`${app("hello.default.svc")}---
apiVersion: serving.knative.dev/v1
kind: Service
metadata: { name: hello }
spec: { template: { spec: { containers: [{ image: "me/hello:1" }] } } }
`);
    expect(model.elements.hello).toMatchObject({ kind: "Container" });
    expect(model.elements.app?.relations).toMatchObject([{ to: "hello" }]);
  });

  it("leaves out a ReplicaSet", async () => {
    const { model, issues } = await loadText(
      app("x").replace("kind: Deployment", "kind: ReplicaSet"),
    );
    expect(model.elements).toEqual({});
    expect(issues).toEqual([]);
  });

  it.each([
    ["postgresql.cnpg.io/v1", "Cluster", "dep-rw", "ContainerDb", "PostgreSQL"],
    ["acid.zalan.do/v1", "postgresql", "dep", "ContainerDb", "PostgreSQL"],
    [
      "acid.zalan.do/v1",
      "postgresql",
      "dep-pooler-repl",
      "ContainerDb",
      "PostgreSQL",
    ],
    [
      "elasticsearch.k8s.elastic.co/v1",
      "Elasticsearch",
      "dep-es-http",
      "ContainerDb",
      "Elasticsearch",
    ],
    [
      "mongodbcommunity.mongodb.com/v1",
      "MongoDBCommunity",
      "dep-svc",
      "ContainerDb",
      "MongoDB",
    ],
    [
      "kafka.strimzi.io/v1",
      "Kafka",
      "dep-kafka-bootstrap",
      "ContainerQueue",
      "Kafka",
    ],
    [
      "rabbitmq.com/v1beta1",
      "RabbitmqCluster",
      "dep",
      "ContainerQueue",
      "RabbitMQ",
    ],
  ])(
    "reads %s %s, reached as %s",
    async (apiVersion, kind, host, elementKind, technology) => {
      const { model } = await loadText(`${app(host)}---
apiVersion: ${apiVersion}
kind: ${kind}
metadata: { name: dep }
spec: {}
`);
      expect(model.elements.dep).toMatchObject({
        kind: elementKind,
        technology,
      });
      expect(model.elements.app?.relations).toMatchObject([{ to: "dep" }]);
    },
  );

  it("does not take another group's kind for an operator's", async () => {
    const { model } = await loadText(
      "apiVersion: cluster.x-k8s.io/v1\nkind: Cluster\nmetadata: { name: c }",
    );
    expect(model.elements).toEqual({});
  });
});

describe("the main container of a pod", () => {
  const pod = (metadata: string): string => `
apiVersion: apps/v1
kind: Deployment
metadata: { name: orders }
spec:
  template:
    metadata: ${metadata}
    spec:
      containers:
        - { name: proxy, image: envoy }
        - { name: orders, image: "node:24" }
        - { name: store, image: "postgres:16" }
`;

  it("is the one named like the workload", async () => {
    const { model } = await loadText(pod("{}"));
    expect(model.elements.orders?.technology).toMatch(/node/iu);
  });

  it("is the one marked as default for kubectl", async () => {
    const { model } = await loadText(
      pod(
        "{ annotations: { kubectl.kubernetes.io/default-container: store } }",
      ),
    );
    expect(model.elements.orders?.kind).toBe("ContainerDb");
  });

  it("is the first when nothing tells them apart", async () => {
    const { model } = await loadText(
      pod("{}").replace("name: orders, image", "name: main, image"),
    );
    expect(model.elements.orders?.technology).toMatch(/envoy/iu);
  });
});
