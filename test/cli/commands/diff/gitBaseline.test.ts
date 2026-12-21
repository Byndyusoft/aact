import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

import path from "pathe";

import { computeDiff } from "../../../../src/diff";
import { loadBaseline } from "../../../../src/diff/baseline";

// Real git repositories: a `<ref>:<path>` baseline must resolve relative
// includes / directories against the ref's tree, never the working tree.

let repo: string;

const git = (...args: string[]): string =>
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- the fixture builds a real repository with the git on PATH, as the code under test does.
  execFileSync("git", args, { cwd: repo, encoding: "utf8" });

const write = (rel: string, content: string): void => {
  const file = path.join(repo, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, "utf8");
};

const commitAll = (): void => {
  git("add", "-A");
  git("commit", "-q", "-m", "snapshot");
};

beforeEach(() => {
  repo = mkdtempSync(path.join(tmpdir(), "aact-git-baseline-"));
  git("init", "-q");
  git("config", "user.email", "test@x");
  git("config", "user.name", "T");
  git("config", "commit.gpgsign", "false");
});

afterEach(() => {
  rmSync(repo, { recursive: true, force: true });
});

const ARCH = `@startuml
!include <C4/C4_Container>
!include ./shared.puml
Container(api, "API", "Go")
Rel(api, db, "reads")
@enduml
`;

describe("loadBaseline — git ref with relative includes", () => {
  it("resolves a PlantUML !include from the ref, not the working tree", async () => {
    write("docs/architecture.puml", ARCH);
    write("docs/shared.puml", `Container(db, "DB", "Postgres")\n`);
    commitAll();
    // Working-tree edit to the included file must not leak into the
    // baseline read at HEAD.
    write("docs/shared.puml", `Container(db, "DB", "MySQL")\n`);

    const baseline = await loadBaseline({
      arg: "HEAD:docs/architecture.puml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(baseline.model.elements.db.technology).toBe("Postgres");

    const current = await loadBaseline({
      arg: path.join(repo, "docs/architecture.puml"),
      sideLabel: "current",
    });
    const data = computeDiff(
      baseline.model,
      current.model,
      baseline.side,
      current.side,
    );
    expect(data.changes.map((c) => [c.address, c.action])).toEqual([
      ["element:db", "modified"],
    ]);
  });

  it("resolves a `./`-relative ref path from a subdirectory", async () => {
    write("docs/architecture.puml", ARCH);
    write("docs/shared.puml", `Container(db, "DB", "Postgres")\n`);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:./architecture.puml",
      sideLabel: "baseline",
      cwd: path.join(repo, "docs"),
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "api",
      "db",
    ]);
  });

  it("loads a kubernetes directory at the ref", async () => {
    write(
      "k8s/orders.yaml",
      "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: orders }\nspec: { template: { spec: { containers: [{ image: nginx }] } } }\n",
    );
    commitAll();
    write(
      "k8s/billing.yaml",
      "apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: billing }\nspec: { template: { spec: { containers: [{ image: nginx }] } } }\n",
    );
    const result = await loadBaseline({
      arg: "HEAD:k8s",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(result.side.format).toBe("kubernetes");
    expect(Object.keys(result.model.elements)).toEqual(["orders"]);
  });

  it("names a missing path at the ref as model.sourceNotFound", async () => {
    write("a.puml", ARCH);
    commitAll();
    await expect(
      loadBaseline({
        arg: "HEAD:missing.puml",
        sideLabel: "baseline",
        cwd: repo,
      }),
    ).rejects.toMatchObject({ kind: "model.sourceNotFound" });
  });
});

describe("loadBaseline — configured format defaults", () => {
  const COMPOSE = `services:
  order-service:
    image: acme/order:1
    depends_on: [order-db]
  order-db:
    image: postgres:16
`;

  it("applies optionsByFormat when the resolved format matches", async () => {
    write("compose.yml", COMPOSE);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:compose.yml",
      sideLabel: "baseline",
      cwd: repo,
      optionsByFormat: { compose: { naming: "kebab-to-camel" } },
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "orderDb",
      "orderService",
    ]);
  });

  it("ignores optionsByFormat for a different format", async () => {
    write("compose.yml", COMPOSE);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:compose.yml",
      sideLabel: "baseline",
      cwd: repo,
      optionsByFormat: { plantuml: { naming: "kebab-to-camel" } },
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "order-db",
      "order-service",
    ]);
  });

  it("falls back to fallbackFormat for an undetectable path", async () => {
    write("Archfile", ARCH.replace("!include ./shared.puml\n", ""));
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:Archfile",
      sideLabel: "baseline",
      cwd: repo,
      fallbackFormat: "plantuml",
    });
    expect(result.side.format).toBe("plantuml");
  });
});

describe("loadBaseline — git ref materialises only what the load reads", () => {
  const PEOPLE = `Person(user, "User")\n`;
  const ENTRY = `@startuml
!include <C4/C4_Container>
!include ../common/people.puml
Container(api, "API", "Go")
Rel(user, api, "uses")
@enduml
`;

  it("resolves a `../` include that leaves the source's directory", async () => {
    write("docs/c4/arch.puml", ENTRY);
    write("docs/common/people.puml", PEOPLE);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:docs/c4/arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "api",
      "user",
    ]);
  });

  it("follows a nested include chain across directories", async () => {
    write(
      "docs/c4/arch.puml",
      `@startuml\n!include <C4/C4_Container>\n!include ../common/people.puml\nContainer(api, "API")\n@enduml\n`,
    );
    write(
      "docs/common/people.puml",
      `!include ./deep/admins.puml\nPerson(user, "User")\n`,
    );
    write("docs/common/deep/admins.puml", `Person(admin, "Admin")\n`);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:docs/c4/arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "admin",
      "api",
      "user",
    ]);
  });

  it("resolves a Structurizr directory include lazily", async () => {
    write(
      "workspace.dsl",
      `workspace {\n  model {\n    !include model\n  }\n}\n`,
    );
    write("model/a.dsl", `a = softwareSystem "A"\n`);
    write("model/b.dsl", `b = softwareSystem "B"\n`);
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:workspace.dsl",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual(["a", "b"]);
  });

  it("resolves a compose include outside the source's directory", async () => {
    write(
      "deploy/compose.yml",
      "include:\n  - ../shared/db.yml\nservices:\n  api:\n    image: acme/api:1\n",
    );
    write("shared/db.yml", "services:\n  db:\n    image: postgres:16\n");
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:deploy/compose.yml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "api",
      "db",
    ]);
  });

  it("names a compose include missing at the ref by its ref path", async () => {
    write(
      "deploy/compose.yml",
      "include:\n  - ../shared/db.yml\nservices:\n  api:\n    image: acme/api:1\n",
    );
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:deploy/compose.yml",
      sideLabel: "baseline",
      cwd: repo,
    });
    const messages = result.issues.map((i) =>
      "message" in i ? String(i.message) : "",
    );
    expect(messages.join("\n")).toContain("HEAD:shared/db.yml");
    expect(messages.join("\n")).not.toContain(tmpdir());
  });

  it("loads a kustomize directory whose resources reach a sibling", async () => {
    const deployment = (name: string): string =>
      `apiVersion: apps/v1\nkind: Deployment\nmetadata: { name: ${name} }\nspec: { template: { spec: { containers: [{ image: nginx }] } } }\n`;
    write("k8s/overlay/kustomization.yaml", "resources:\n  - ../base\n");
    write("k8s/base/orders.yaml", deployment("orders"));
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:k8s/overlay",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements)).toEqual(["orders"]);
  });

  it("builds a kustomization with a base, patches and env files", async () => {
    write(
      "k8s/overlay/kustomization.yaml",
      "resources: [../base]\nnamePrefix: p-\npatches: [{ path: ../patches/p.yaml }]\n",
    );
    write("k8s/base/Kustomization", "resources: [orders.yaml]\n");
    write(
      "k8s/base/orders.yaml",
      "apiVersion: v1\nkind: Pod\nmetadata: { name: orders }\nspec: { containers: [{ name: a, image: nginx }] }\n",
    );
    write(
      "k8s/patches/p.yaml",
      "apiVersion: v1\nkind: Pod\nmetadata: { name: orders }\nspec: { containers: [{ name: a, image: postgres }] }\n",
    );
    commitAll();
    const result = await loadBaseline({
      arg: "HEAD:k8s/overlay",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(result.model.elements["p-orders"]?.kind).toBe("ContainerDb");
  });

  it("reads the .env and env_file of a compose file from the ref", async () => {
    write("app/.env", "STORE=db\n");
    write("app/api.env", "CACHE_HOST=cache\n");
    write(
      "app/compose.yaml",
      `services:
  db: { image: postgres }
  cache: { image: redis }
  api:
    image: api
    env_file: [{ path: api.env, required: false }, { path: none.env, required: false }]
    environment: { STORE_HOST: "$STORE" }
`,
    );
    commitAll();
    write("app/.env", "STORE=cache\n");
    const result = await loadBaseline({
      arg: "HEAD:app/compose.yaml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(result.model.elements.api?.relations.map((r) => r.to)).toEqual([
      "db",
      "cache",
    ]);
  });

  it("reports an include missing at the ref by its ref path", async () => {
    write("docs/c4/arch.puml", ENTRY);
    commitAll();
    // Present in the working tree only — must not leak into the ref read.
    write("docs/common/people.puml", PEOPLE);
    const error = await loadBaseline({
      arg: "HEAD:docs/c4/arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    }).catch((error_: unknown) => error_);
    expect(error).toMatchObject({
      kind: "model.sourceNotFound",
      context: {
        missing: "HEAD:docs/common/people.puml",
        includedFrom: "HEAD:docs/c4/arch.puml",
      },
    });
    const { message } = error as Error;
    expect(message).toContain("HEAD:docs/common/people.puml");
    expect(message).not.toContain(tmpdir());
    expect(message).not.toContain("aact-diff-");
  });

  it("rejects an include that climbs out of the repository", async () => {
    write(
      "arch.puml",
      `@startuml\n!include ../outside.puml\nPerson(user, "User")\n@enduml\n`,
    );
    commitAll();
    const error = await loadBaseline({
      arg: "HEAD:arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    }).catch((error_: unknown) => error_);
    expect(error).toMatchObject({ kind: "model.sourceNotFound" });
    expect((error as Error).message).toMatch(
      /include "\.\.\/outside\.puml" in HEAD:arch\.puml:2 points outside the repository/,
    );
  });

  it("rewrites scratch paths in a parse error", async () => {
    write("docs/arch.puml", `@startuml\n!include ./broken.puml\n@enduml\n`);
    write("docs/broken.puml", `Container(api, "API"\n`);
    commitAll();
    const error = await loadBaseline({
      arg: "HEAD:docs/arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    }).catch((error_: unknown) => error_);
    expect(error).toMatchObject({ kind: "model.parseError" });
    expect((error as Error).message).not.toContain("aact-diff-");
  });

  it("does not run checkout filters or touch unrelated files", async () => {
    write("arch.puml", ARCH.replace("!include ./shared.puml\n", ""));
    write(".gitattributes", "*.bin filter=boom\n");
    write("vendor/big.bin", "x".repeat(1024 * 1024));
    commitAll();
    // A smudge filter that would leave a marker if anything checked the
    // repository out (an earlier version ran checkout-index --all).
    const marker = path.join(repo, "smudged");
    git("config", "filter.boom.smudge", `touch '${marker}'; cat`);
    git("config", "filter.boom.required", "true");
    const result = await loadBaseline({
      arg: "HEAD:arch.puml",
      sideLabel: "baseline",
      cwd: repo,
    });
    expect(Object.keys(result.model.elements)).toEqual(["api"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("rejects a ref that starts with `-`", async () => {
    write("arch.puml", ARCH);
    commitAll();
    await expect(
      loadBaseline({
        arg: "--output=x:arch.puml",
        sideLabel: "baseline",
        cwd: repo,
      }),
    ).rejects.toMatchObject({
      kind: "model.sourceNotFound",
      message: expect.stringContaining('must not start with "-"') as string,
    });
  });
});

describe("loadBaseline — formatFlag", () => {
  it("names the caller's flag in the missing-format hint", async () => {
    write("Archfile", ARCH);
    commitAll();
    await expect(
      loadBaseline({
        arg: "HEAD:Archfile",
        sideLabel: "baseline",
        cwd: repo,
        formatFlag: "--diff-format",
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Pass --diff-format <fmt>") as string,
    });
  });

  it("defaults to --<sideLabel>-format", async () => {
    write("Archfile", ARCH);
    commitAll();
    await expect(
      loadBaseline({ arg: "HEAD:Archfile", sideLabel: "baseline", cwd: repo }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(
        "Pass --baseline-format <fmt>",
      ) as string,
    });
  });
});

describe("loadBaseline — empty path after the ref", () => {
  it.each(["HEAD:", "HEAD: "])(
    "rejects %j instead of loading the root tree",
    async (arg) => {
      write("arch.puml", ARCH);
      commitAll();
      await expect(
        loadBaseline({ arg, sideLabel: "baseline", cwd: repo }),
      ).rejects.toMatchObject({
        kind: "model.sourceNotFound",
        message: expect.stringContaining("has no path") as string,
      });
    },
  );
});
