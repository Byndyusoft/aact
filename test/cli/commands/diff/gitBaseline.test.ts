import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
