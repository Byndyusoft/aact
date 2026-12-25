import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";

import { YamlParseError } from "../../../src/formats/_shared/yamlSourceMap";
import { load } from "../../../src/formats/kubernetes/load";
import type { ParsedManifest } from "../../../src/formats/kubernetes/types";
import { walkManifests } from "../../../src/formats/kubernetes/walkManifests";
import type { ModelIssue } from "../../../src/model";

/** Expected results are those of `kubectl kustomize`. */

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-kustomize-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const write = async (files: Record<string, string>): Promise<void> => {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
};

const codes = (issues: readonly ModelIssue[]): string[] =>
  issues.map((i) => (i.kind === "loader-warning" ? i.code : i.kind));

const build = async (files: Record<string, string>, entry = ".") => {
  await write(files);
  const { manifests, issues } = await walkManifests(path.join(dir, entry));
  const find = (kind: string, name?: string): ParsedManifest | undefined =>
    manifests.find(
      (m) =>
        m.kind === kind && (name === undefined || m.metadata.name === name),
    );
  return {
    manifests,
    issues,
    find,
    names: manifests.map((m) => `${m.kind}/${m.metadata.name}`),
  };
};

const DEPLOY = `apiVersion: apps/v1
kind: Deployment
metadata: { name: api, labels: { tier: back } }
spec:
  selector: { matchLabels: { app: api } }
  template:
    metadata: { labels: { app: api } }
    spec:
      containers:
        - name: api
          image: registry:5000/api:1
          env:
            - { name: DB_HOST, value: db }
            - { name: KEY, valueFrom: { configMapKeyRef: { name: cfg, key: K } } }
`;
const SERVICE = `apiVersion: v1
kind: Service
metadata: { name: api }
spec: { selector: { app: api } }
`;

type Container = Record<string, unknown> & {
  readonly env?: readonly { readonly name: string }[];
};
const containersOf = (manifest: ParsedManifest | undefined): Container[] =>
  (
    manifest?.spec as
      { template: { spec: { containers: Container[] } } } | undefined
  )?.template.spec.containers ?? [];

describe("kustomize resources", () => {
  it("reads files, directories, bases and other kustomizations", async () => {
    const { names, issues } = await build({
      "kustomization.yaml":
        "resources: [./deploy.yaml, plain, { url: bad }]\nbases: [base]\n",
      "deploy.yaml": DEPLOY,
      "ignored.yaml": DEPLOY.replace("name: api", "name: ignored"),
      "plain/svc.yaml": SERVICE,
      "base/Kustomization": "resources: [ns.yaml]",
      "base/ns.yaml": "apiVersion: v1\nkind: Namespace\nmetadata: { name: n }",
    });
    expect(names).toEqual(["Deployment/api", "Service/api", "Namespace/n"]);
    expect(issues).toEqual([]);
  });

  it("points a manifest at the file it comes from", async () => {
    const { find } = await build({
      "kustomization.yaml": "resources: [deploy.yaml]\nnamePrefix: p-",
      "deploy.yaml": DEPLOY,
    });
    expect(find("Deployment")?.sourceLocation).toMatchObject({
      file: path.join(dir, "deploy.yaml"),
      start: { line: 3 },
    });
  });

  it.each([
    "https://example.com/manifest.yaml",
    "github.com/org/repo/path",
    "git@github.com:org/repo.git",
    "ssh://git@gitlab.com/team/manifests",
    "git::https://example.com/r.git",
  ])("warns about the remote resource %s", async (ref) => {
    const { issues } = await build({
      "kustomization.yaml": `resources: ["${ref}"]\ncomponents: ["${ref}"]`,
    });
    expect(codes(issues)).toEqual([
      "kustomize-remote-unsupported",
      "kustomize-remote-unsupported",
    ]);
  });

  it("warns about a remote patch without calling it missing", async () => {
    const { issues } = await build({
      "kustomization.yaml":
        "patches: [{ path: https://example.com/patch.yaml }]",
    });
    expect(codes(issues)).toEqual(["kustomize-remote-unsupported"]);
  });

  it("warns about what it cannot find or apply", async () => {
    const { issues } = await build({
      "kustomization.yaml": `resources: [gone.yaml]
components: [gone]
patches: [{ path: gone.yaml }]
helmCharts: [{ name: x }]
replacements: []`,
    });
    expect(codes(issues)).toEqual([
      "kustomize-advanced-unsupported",
      "kustomize-resource-missing",
      "kustomize-resource-missing",
      "kustomize-resource-missing",
    ]);
    expect(issues[0]).toMatchObject({
      message: expect.stringContaining("uses helmCharts, replacements,"),
    });
  });

  it("stops at kustomizations that refer to each other", async () => {
    const { issues } = await build(
      {
        "a/kustomization.yaml": "resources: [../b]",
        "b/kustomization.yaml": "resources: [../a]",
      },
      "a",
    );
    expect(codes(issues)).toEqual(["kustomize-cycle"]);
  });

  it("throws on broken YAML, takes merge keys and an empty file", async () => {
    await write({ "bad/kustomization.yaml": "resources:\n  - a\n bad: [" });
    await expect(walkManifests(path.join(dir, "bad"))).rejects.toBeInstanceOf(
      YamlParseError,
    );
    const { names } = await build(
      {
        "ok/kustomization.yaml":
          "x: &x\n  resources: [a.yaml, empty]\n<<: *x\n",
        "ok/a.yaml": SERVICE,
        "ok/empty/kustomization.yaml": "not-a-map",
      },
      "ok",
    );
    expect(names).toEqual(["Service/api"]);
  });

  it("uses a base once per variant, and once across separate overlays", async () => {
    const files = {
      "base/kustomization.yaml": "resources: [deploy.yaml]",
      "base/deploy.yaml": DEPLOY,
      "overlays/dev/kustomization.yaml":
        "resources: [../../base]\nnamePrefix: dev-",
      "overlays/prod/kustomization.yaml":
        "resources: [../../base]\nnamePrefix: prod-",
      "all/kustomization.yaml":
        "resources: [../overlays/dev, ../overlays/prod]",
    };
    const all = await build(files, "all");
    expect(all.names).toEqual(["Deployment/dev-api", "Deployment/prod-api"]);
    const tree = await build(files);
    expect(tree.names).toEqual(["Deployment/dev-api", "Deployment/prod-api"]);
    await fs.rm(path.join(dir, "all"), { recursive: true });
    expect((await build({})).names).toEqual(["Deployment/api"]);
  });
});

describe("kustomize transformers", () => {
  it("renames, moves to a namespace, and lets references follow", async () => {
    const { names, find, manifests } = await build(
      {
        "base/kustomization.yaml": `resources: [all.yaml]
namePrefix: b-
configMapGenerator: [{ name: cfg, literals: ["K='v=1'"] }]`,
        "base/all.yaml": `${DEPLOY}---
apiVersion: v1
kind: Namespace
metadata: { name: old }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata: { name: role }
`,
        "top/kustomization.yaml": `resources: [../base]
namespace: shop
nameSuffix: -s
patches:
  - { target: { kind: Deployment, name: api }, patch: '[{ op: add, path: /metadata/labels/a~1b, value: x }]' }`,
      },
      "top",
    );
    expect(names).toEqual([
      "Deployment/b-api-s",
      "Namespace/shop",
      "ClusterRole/b-role-s",
      "ConfigMap/b-cfg-s",
    ]);
    expect(find("ClusterRole")?.metadata.namespace).toBeUndefined();
    expect(manifests[0]?.metadata).toMatchObject({
      namespace: "shop",
      labels: { "a/b": "x" },
    });
    expect(containersOf(manifests[0])[0]?.env?.[1]).toMatchObject({
      valueFrom: { configMapKeyRef: { name: "b-cfg-s" } },
    });
    expect(find("ConfigMap")?.raw.data).toEqual({ K: "v=1" });
  });

  it("adds labels and annotations where Kubernetes looks for them", async () => {
    const { find } = await build({
      "kustomization.yaml": `resources: [all.yaml]
commonLabels: { env: prod }
labels:
  - { pairs: { only: meta } }
  - { pairs: { pod: "yes" }, includeTemplates: true }
commonAnnotations: { aact.tags: core }`,
      "all.yaml": `${DEPLOY}---\n${SERVICE}---
apiVersion: batch/v1
kind: CronJob
metadata: { name: job }
spec: { jobTemplate: { spec: { template: { spec: { containers: [] } } } } }
---
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata: { name: r }
spec: { selector: { matchLabels: { app: r } }, template: { spec: { containers: [] } } }
`,
    });
    const deploy = find("Deployment");
    expect(deploy?.metadata).toMatchObject({
      labels: { tier: "back", env: "prod", only: "meta", pod: "yes" },
      annotations: { "aact.tags": "core" },
    });
    expect(deploy?.spec).toMatchObject({
      selector: { matchLabels: { app: "api", env: "prod" } },
      template: {
        metadata: { labels: { app: "api", env: "prod", pod: "yes" } },
      },
    });
    expect(find("Service")?.spec?.selector).toEqual({
      app: "api",
      env: "prod",
    });
    expect(find("CronJob")?.spec).toMatchObject({
      jobTemplate: {
        spec: { template: { metadata: { labels: { env: "prod" } } } },
      },
    });
    // Kustomize does not know the fields of a custom resource.
    expect(find("Rollout")?.spec?.selector).toEqual({
      matchLabels: { app: "r" },
    });
  });

  it.each([
    ["{ newTag: 1.27 }", "registry:5000/api:1.27"],
    ["{ newName: mirror/api }", "mirror/api:1"],
    ["{ newName: x, digest: 'sha256:f' }", "x@sha256:f"],
    ["{ newTag: '2', digest: 'sha256:f' }", "registry:5000/api:2@sha256:f"],
    ["{ tagSuffix: -rc }", "registry:5000/api:1-rc"],
    ["{ tagSuffix: -rc, newTag: '2' }", "registry:5000/api:2"],
  ])("replaces an image: %s", async (change, expected) => {
    const { find } = await build({
      "kustomization.yaml": `resources: [d.yaml]
images:
  - { name: other, newTag: "9" }
  - { name: "registry:5000/api", ${change.slice(1)}`,
      "d.yaml": DEPLOY,
    });
    expect(containersOf(find("Deployment"))[0]?.image).toBe(expected);
  });
});

describe("kustomize image names", () => {
  const imageAfter = async (image: string, entry: string) => {
    const { find } = await build({
      "kustomization.yaml": `resources: [d.yaml]\nimages: [${entry}]`,
      "d.yaml": `apiVersion: v1
kind: Pod
metadata: { name: api }
spec: { containers: [{ name: api, image: "${image}" }] }`,
    });
    return (find("Pod")?.spec?.containers as { image: string }[])[0].image;
  };

  it.each([
    ["org/api:1", "{ name: org/.*, newTag: '9' }", "org/api:9"],
    ["org/api:1", "{ name: org/.*, newName: x }", "x:1"],
    ["org/api@sha256:a", "{ name: org/api, newTag: '9' }", "org/api:9"],
    ["org/api@sha256:a", "{ name: org/api, tagSuffix: -rc }", "org/api:-rc"],
    ["org/api:1@sha256:a", "{ name: org/api, tagSuffix: -b }", "org/api:1-b"],
    // The whole name has to match, and a broken expression matches nothing.
    ["org/api:1", "{ name: api, newTag: '9' }", "org/api:1"],
    ["org/api:1", "{ name: 'org/[', newTag: '9' }", "org/api:1"],
    ["org/api:1", "{ newTag: '9' }", "org/api:1"],
    // Patterns of Go, which JavaScript writes in another way or not at all.
    ["org/api:1", "{ name: '*', newTag: '9' }", "org/api:9"],
    ["org/api:1", "{ name: '*api', newTag: '9' }", "org/api:9"],
    ["org/api:1", "{ name: '(?i)ORG/API', newTag: '9' }", "org/api:9"],
    ["org/api:1", "{ name: '[[:alpha:]/]+', newTag: '9' }", "org/api:9"],
    ["org/api:1", "{ name: '[^[:alpha:]]+', newTag: '9' }", "org/api:1"],
    ["org/api:1", "{ name: '[]a-z/[]+', newTag: '9' }", "org/api:9"],
    [
      "org/api:1",
      String.raw`{ name: '(?P<x>org)\/\w+', newTag: '9' }`,
      "org/api:9",
    ],
  ])("%s with %s", async (image, entry, expected) => {
    expect(await imageAfter(image, entry)).toBe(expected);
  });

  it.each([
    "org/[",
    "(?!x)org/api",
    String.raw`\Aorg/api`,
    "[[:^digit:]/]+",
    String.raw`[\pL/]+`,
    "a**",
    "[z-a]",
  ])("says that %s was not applied", async (name) => {
    const { find, issues } = await build({
      "kustomization.yaml": `resources: [d.yaml]\nimages: [{ name: '${name}', newTag: '9' }]`,
      "d.yaml": DEPLOY,
    });
    expect(containersOf(find("Deployment"))[0]?.image).not.toContain(":9");
    expect(issues).toEqual([
      expect.objectContaining({
        code: "kustomize-image-not-applied",
        message: expect.stringContaining(`"${name}"`) as string,
      }),
    ]);
  });
});

describe("kustomize generators", () => {
  it("reads literals, files and env files, and merges into a base", async () => {
    const { find } = await build(
      {
        "base/kustomization.yaml": `configMapGenerator:
  - { name: cfg, literals: [A=1, B=1, broken] }
  - { name: gone, literals: [A=1] }
secretGenerator:
  - { name: sec, env: s.env, files: [f.txt, key=f.txt], namespace: shop }
  - { literals: [A=1] }`,
        "base/s.env": '# c\nP="q" # x\nbroken\n',
        "base/f.txt": "text",
        "top/kustomization.yaml": `resources: [../base]
configMapGenerator:
  - { name: cfg, behavior: merge, literals: [B=2] }
  - { name: gone, behavior: replace, literals: [C=3] }`,
      },
      "top",
    );
    expect(find("ConfigMap", "cfg")?.raw.data).toEqual({ A: "1", B: "2" });
    expect(find("ConfigMap", "gone")?.raw.data).toEqual({ C: "3" });
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    expect(find("Secret")?.raw.data).toEqual({
      P: base64('"q" # x'),
      "f.txt": base64("text"),
      key: base64("text"),
    });
  });

  it("draws relations from the generated values", async () => {
    await write({
      "kustomization.yaml": `resources: [all.yaml]
configMapGenerator: [{ name: cfg, literals: ["K=http://store:80"] }]
namePrefix: x-`,
      "all.yaml": `${DEPLOY}---
apiVersion: v1
kind: Service
metadata: { name: store }
spec: { selector: { app: store } }
---
${DEPLOY.replaceAll(": api", ": store")}`,
    });
    const { model } = await load(dir);
    // The host in the value stays `store`, the Service is `x-store` now.
    expect(model.elements["x-api"]?.relations).toEqual([]);
    await write({
      "kustomization.yaml": `resources: [all.yaml]
configMapGenerator: [{ name: cfg, literals: ["K=http://store:80"] }]`,
    });
    const plain = await load(dir);
    expect(plain.model.elements.api?.relations).toMatchObject([
      { to: "store" },
    ]);
  });
});

describe("kustomize components", () => {
  it("apply to everything gathered so far", async () => {
    const { names, find } = await build(
      {
        "deploy.yaml": DEPLOY,
        "top/kustomization.yaml":
          "resources: [../base]\ncomponents: [../comp]\n",
        "base/kustomization.yaml": "resources: [svc.yaml, d.yaml]",
        "base/svc.yaml": SERVICE,
        "base/d.yaml": DEPLOY,
        "comp/kustomization.yaml": `kind: Component
resources: [ns.yaml]
patches: [{ path: patch.yaml }]`,
        "comp/ns.yaml":
          "apiVersion: v1\nkind: Namespace\nmetadata: { name: n }",
        "comp/patch.yaml": `apiVersion: apps/v1
kind: Deployment
metadata: { name: api, annotations: { patched: "1" } }`,
      },
      "top",
    );
    expect(names).toEqual(["Service/api", "Deployment/api", "Namespace/n"]);
    expect(find("Deployment")?.metadata.annotations).toEqual({ patched: "1" });
  });
});

describe("kustomize patches", () => {
  const patched = async (patches: string, extra = {}) => {
    const { find, issues, names } = await build({
      "kustomization.yaml": `resources: [d.yaml, s.yaml]\n${patches}`,
      "d.yaml": DEPLOY,
      "s.yaml": SERVICE,
      ...extra,
    });
    const deploy = find("Deployment");
    return { deploy, containers: containersOf(deploy), issues, names };
  };
  const merge = (spec: string): string => `patchesStrategicMerge:
  - |
    apiVersion: apps/v1
    kind: Deployment
    metadata: { name: api }
    spec: { template: { spec: ${spec} } }`;

  it("merges containers and variables by name, the patch's first", async () => {
    const { containers } = await patched(
      merge(
        "{ containers: [{ name: side, image: envoy, env: [{ name: X, $patch: delete }] }, { name: api, image: null, env: [{ name: NEW, value: n }, { name: DB_HOST, value: other }] }] }",
      ),
    );
    expect(containers).toEqual([
      { name: "side", image: "envoy", env: [] },
      {
        name: "api",
        env: [
          { name: "NEW", value: "n" },
          { name: "DB_HOST", value: "other" },
          {
            name: "KEY",
            valueFrom: { configMapKeyRef: { name: "cfg", key: "K" } },
          },
        ],
      },
    ]);
  });

  it("deletes and replaces on request", async () => {
    const gone = await patched(
      merge(
        "{ containers: [{ name: api, env: [{ name: KEY, $patch: delete }] }], dnsConfig: { $patch: delete } }",
      ),
    );
    expect(gone.containers[0]?.env?.map((e) => e.name)).toEqual(["DB_HOST"]);
    const replaced = await patched(
      merge("{ $patch: replace, containers: [{ name: b }] }"),
    );
    expect(replaced.containers).toEqual([{ name: "b" }]);
    const list = await patched(
      merge("{ containers: [{ $patch: replace }, { name: c }] }"),
    );
    expect(list.containers).toEqual([{ name: "c" }]);
  });

  it("removes a whole resource", async () => {
    const { names } = await patched(`patches:
  - patch: |
      { apiVersion: apps/v1, kind: Deployment, metadata: { name: api }, $patch: delete }`);
    expect(names).toEqual(["Service/api"]);
  });

  it("replaces a list without names, and every list of a custom resource", async () => {
    const { containers } = await patched(merge("{ containers: [plain] }"));
    expect(containers).toEqual(["plain"]);
    const { find } = await build({
      "kustomization.yaml": `resources: [r.yaml]
patches: [{ target: { kind: Rollout }, path: p.yaml }]`,
      "r.yaml": DEPLOY.replace("apps/v1", "argoproj.io/v1alpha1").replace(
        "Deployment",
        "Rollout",
      ),
      "p.yaml":
        "metadata: { name: any }\nspec: { template: { spec: { containers: [{ name: new }] } } }",
    });
    expect(containersOf(find("Rollout", "api"))).toEqual([{ name: "new" }]);
  });

  it("runs JSON patches from both fields", async () => {
    const { deploy, containers } = await patched(
      `patches:
  - target: { kind: Deployment }
    path: ops.yaml
patchesJson6902:
  - target: { group: apps, version: v1, kind: Deployment, name: api }
    patch: '[{ "op": "add", "path": "/spec/template/spec/containers/0", "value": { "name": "first" } }]'`,
      {
        "ops.yaml": `- { op: test, path: /metadata/name, value: api }
- { op: replace, path: /spec/template/spec/containers/0/image, value: new }
- { op: remove, path: /spec/template/spec/containers/0/env/0 }
- { op: add, path: /spec/template/spec/containers/0/env/-, value: { name: Z } }
- { op: copy, from: /metadata/name, path: /metadata/labels/copied }
- { op: move, from: /metadata/labels/tier, path: /metadata/labels/moved }`,
      },
    );
    expect(deploy?.metadata.labels).toEqual({ copied: "api", moved: "back" });
    expect(containers.map((c) => c.name)).toEqual(["first", "api"]);
    expect(containers[1]).toMatchObject({ image: "new" });
    expect(containers[1]?.env?.map((e) => e.name)).toEqual(["KEY", "Z"]);
  });

  it.each([
    "{ op: test, path: /kind, value: X }",
    "{ op: replace, path: /none, value: 1 }",
    "{ op: remove, path: /a/b/c }",
    "{ op: jump, path: /kind }",
    "{ op: add, path: kind }",
  ])("warns about an operation that does not fit: %s", async (operation) => {
    const { issues, deploy } = await patched(
      `patches: [{ target: { kind: Deployment }, patch: "[${operation}]" }]`,
    );
    expect(codes(issues)).toEqual(["kustomize-patch-not-applied"]);
    expect(deploy?.metadata.name).toBe("api");
  });

  it("changes name and kind only when the options allow it", async () => {
    const patched = async (options: string) => {
      const { find, names } = await build(
        {
          "base/kustomization.yaml": `resources: [d.yaml]
patches:
  - target: { kind: Deployment }
    options: { ${options} }
    patch: |
      apiVersion: apps/v1
      kind: StatefulSet
      metadata: { name: api-v2, namespace: other }
  - target: { kind: ConfigMap }
    options: { ${options} }
    patch: |
      apiVersion: v1
      kind: ConfigMap
      metadata: { name: cfg-v2 }`,
          "base/d.yaml": `${DEPLOY}---
apiVersion: v1
kind: ConfigMap
metadata: { name: cfg }
---
apiVersion: v1
kind: Pod
metadata: { name: web }
spec: { containers: [{ name: web, envFrom: [{ configMapRef: { name: cfg } }] }] }`,
          // An outer kustomization may still use the old name.
          "top/kustomization.yaml": `resources: [../base]
patches:
  - target: { name: api }
    patch: '[{ "op": "add", "path": "/metadata/labels/old", "value": "y" }]'`,
        },
        "top",
      );
      const workload = find("Deployment") ?? find("StatefulSet");
      expect(workload?.metadata).toMatchObject({ labels: { old: "y" } });
      expect(workload?.metadata.namespace).toBeUndefined();
      const [web] = find("Pod")?.spec?.containers as Record<string, unknown>[];
      return [...names, JSON.stringify(web.envFrom)];
    };
    const reference = (name: string) =>
      JSON.stringify([{ configMapRef: { name } }]);

    expect(await patched("")).toEqual([
      "Deployment/api",
      "ConfigMap/cfg",
      "Pod/web",
      reference("cfg"),
    ]);
    expect(await patched("allowNameChange: true")).toEqual([
      "Deployment/api-v2",
      "ConfigMap/cfg-v2",
      "Pod/web",
      reference("cfg-v2"),
    ]);
    expect(await patched("allowKindChange: true")).toEqual([
      "StatefulSet/api",
      "ConfigMap/cfg",
      "Pod/web",
      reference("cfg"),
    ]);
  });

  it("warns about a patch for a resource that is not there", async () => {
    const { issues } = await patched(
      merge("{}").replace("name: api", "name: nobody"),
    );
    expect(issues).toMatchObject([
      {
        code: "kustomize-patch-not-applied",
        message: expect.stringContaining('Deployment "nobody"'),
      },
    ]);
  });

  it.each([
    ["kind: Deploy.*", true],
    ["kind: Deploy", false],
    ["name: '('", false],
    ["group: apps, version: v1", true],
    ["namespace: default", true],
    ["namespace: shop", false],
    ["labelSelector: 'tier=back'", true],
    ["labelSelector: 'tier==front'", false],
    ["labelSelector: 'tier!=front,tier'", true],
    ["labelSelector: 'tier in (front, back),!gone'", true],
    ["labelSelector: 'tier notin (back)'", false],
    ["annotationSelector: some", false],
  ])("picks the target by { %s }", async (target, matches) => {
    const { deploy } = await patched(
      `patches: [{ target: { ${target} }, patch: '[{ op: add, path: /metadata/labels, value: { hit: "1" } }]' }]`,
    );
    expect("hit" in (deploy?.metadata.labels ?? {})).toBe(matches);
  });
});
