import { fc, test } from "@fast-check/vitest";
import consola from "consola";

import { plantumlSyntax } from "../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../src/formats/structurizr/syntax";
import { dbPerServiceRule } from "../../src/rules";
import { applyEdits } from "../../src/rules/lib/applyEdits";
import { loadDslString } from "../helpers/loadDslString";
import { loadPumlString } from "../helpers/loadPumlString";
import type { ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const nameArb = fc
  .string({ minLength: 2, maxLength: 8 })
  .filter((s) => /^[a-z][a-z0-9_]*$/.test(s));

const dbSpec = (name = "orders_db", label = "Orders DB"): ElementSpec => ({
  name,
  label,
  kind: "ContainerDb",
});

const buildModel = (elements: ElementSpec[]) => makeModel({ elements });

const STDLIB =
  "!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml";

const pumlFix = async (puml: string, violationElement: string) => {
  const { model, source } = await loadPumlString(puml);
  const fixes = dbPerServiceRule.fix!({
    model,
    violations: [
      { target: violationElement, targetKind: "element" as const, message: "" },
    ],
    syntax: plantumlSyntax,
    options: undefined,
  });
  const edits = fixes.flatMap((f) => f.edits);
  const { content } = applyEdits(source, edits);
  return { fixes, content };
};

describe("dbPerServiceRule.check", () => {
  it("no violation when each DB has single accessor", () => {
    const model = buildModel([
      { name: "a", relations: [{ to: "db_a" }] },
      dbSpec("db_a"),
    ]);
    expect(dbPerServiceRule.check(model)).toHaveLength(0);
  });

  it("violation when DB shared between multiple containers", () => {
    const model = buildModel([
      { name: "a", relations: [{ to: "shared_db" }] },
      { name: "b", relations: [{ to: "shared_db" }] },
      dbSpec("shared_db"),
    ]);
    const v = dbPerServiceRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].target).toBe("shared_db");
    expect(v[0].message).toContain("a");
    expect(v[0].message).toContain("b");
  });

  it("non-DB shared is fine", () => {
    const model = buildModel([
      { name: "a", relations: [{ to: "common" }] },
      { name: "b", relations: [{ to: "common" }] },
      { name: "common" },
    ]);
    expect(dbPerServiceRule.check(model)).toHaveLength(0);
  });

  it("primary anchor points at the DB element declaration, not at any accessor edge", () => {
    // The conceptual location of "this DB has too many owners" is the
    // DB declaration. Anchoring at one of the edges (as the rule
    // historically did) sent every dbPerService violation to whichever
    // Rel(...) happened to be registered first — which is meaningless
    // for the consumer trying to understand the violation.
    const dbLoc = {
      file: "arch.puml",
      start: { line: 10, col: 1, offset: 100 },
      end: { line: 10, col: 25, offset: 124 },
    };
    const edgeLoc = {
      file: "arch.puml",
      start: { line: 25, col: 1, offset: 400 },
      end: { line: 25, col: 30, offset: 429 },
    };
    const model = buildModel([
      { name: "a", relations: [{ to: "shared_db", sourceLocation: edgeLoc }] },
      { name: "b", relations: [{ to: "shared_db" }] },
      { ...dbSpec("shared_db"), sourceLocation: dbLoc },
    ]);
    const [v] = dbPerServiceRule.check(model);
    expect(v.sourceLocation).toEqual(dbLoc);
  });

  it("treats ComponentDb the same as ContainerDb (shared DB detection)", () => {
    // The C4 stdlib distinguishes ContainerDb (level-2) from
    // ComponentDb (level-3); both denote data stores. The rule
    // should fire on either kind being shared between multiple
    // accessors, not just ContainerDb.
    const model = buildModel([
      { name: "a", relations: [{ to: "shared_comp_db" }] },
      { name: "b", relations: [{ to: "shared_comp_db" }] },
      { name: "shared_comp_db", kind: "ComponentDb" },
    ]);
    const v = dbPerServiceRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].target).toBe("shared_comp_db");
  });

  it("each accessor edge becomes a related location with accessor name as label", () => {
    const edgeA = {
      file: "arch.puml",
      start: { line: 25, col: 1, offset: 400 },
      end: { line: 25, col: 30, offset: 429 },
    };
    const edgeB = {
      file: "arch.puml",
      start: { line: 26, col: 1, offset: 460 },
      end: { line: 26, col: 30, offset: 489 },
    };
    const model = buildModel([
      { name: "a", relations: [{ to: "shared_db", sourceLocation: edgeA }] },
      { name: "b", relations: [{ to: "shared_db", sourceLocation: edgeB }] },
      dbSpec("shared_db"),
    ]);
    const [v] = dbPerServiceRule.check(model);
    expect(v.relatedLocations).toEqual([
      { sourceLocation: edgeA, message: "accessor: a" },
      { sourceLocation: edgeB, message: "accessor: b" },
    ]);
  });
});

describe("dbPerServiceRule.check — distinct accessors", () => {
  it("one accessor with several edges to the DB is a single owner", () => {
    const model = buildModel([
      {
        name: "orders_repo",
        tags: ["repo"],
        relations: [
          { to: "orders_db", description: "reads" },
          { to: "orders_db", description: "writes" },
        ],
      },
      dbSpec("orders_db"),
    ]);
    expect(dbPerServiceRule.check(model)).toHaveLength(0);
  });

  it("names each accessor once in the message", () => {
    const model = buildModel([
      {
        name: "a",
        relations: [{ to: "orders_db" }, { to: "orders_db" }],
      },
      { name: "b", relations: [{ to: "orders_db" }] },
      dbSpec("orders_db"),
    ]);
    const v = dbPerServiceRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/^shared between a, b —/);
  });
});

describe("dbPerServiceRule.fix", () => {
  it("returns empty for empty violations", async () => {
    const { model } = await loadPumlString(
      ["@startuml", STDLIB, "@enduml"].join("\n"),
    );
    expect(
      dbPerServiceRule.fix!({
        model,
        violations: [],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });

  it("returns no fix when db has one accessor", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders_db");
    expect(fixes).toHaveLength(0);
  });

  it("redirects the non-owner accessor through the repo-tagged owner", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes, content } = await pumlFix(puml, "orders_db");
    expect(fixes).toHaveLength(1);
    expect(fixes[0].ruleId).toBe("dbPerService");
    expect(content).toContain("Rel(payments, orders_repo");
    expect(content).not.toMatch(/Rel\(payments, orders_db,\s*""\)/);
    // Owner's edge stays untouched
    expect(content).toContain('Rel(orders_repo, orders_db, "")');
  });

  it("does not redirect a co-owner through another repo — warns instead", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(repo_a, "A", $tags="repo")',
      'Container(repo_b, "B", $tags="repo")',
      'Container(orders, "Orders")',
      'ContainerDb(orders_db, "DB")',
      'Rel(repo_a, orders_db, "")',
      'Rel(repo_b, orders_db, "")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes, content } = await pumlFix(puml, "orders_db");
    // The owner choice is part of the fix description, visible under --fix.
    expect(fixes[0].description).toContain(
      "several owners (repo_a, repo_b) — picked repo_a",
    );
    // The plain consumer is still routed through the first owner…
    expect(content).toContain("Rel(orders, repo_a");
    // …but the co-owner keeps its own DB edge, with a warning.
    expect(content).toContain('Rel(repo_b, orders_db, "")');
    expect(content).not.toContain("Rel(repo_b, repo_a");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(
      /^fix dbPerService: "repo_b" also owns orders_db/,
    );
  });

  it("among several owners prefers the one in the DB's boundary", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(repo_a, "A", $tags="repo")',
      'System_Boundary(shop, "Shop") {',
      '  Container(repo_b, "B", $tags="repo")',
      '  ContainerDb(orders_db, "DB")',
      "}",
      'Rel(repo_a, orders_db, "")',
      'Rel(repo_b, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    expect(dbPerServiceRule.check(model)).toHaveLength(1);
    const { fixes } = await pumlFix(puml, "orders_db");
    // Both are owners, so nothing is rewired — the warning says so.
    expect(fixes).toEqual([]);
    expect(consola.warn).toHaveBeenCalledWith(
      expect.stringContaining('"repo_a" also owns orders_db'),
    );
  });

  it("withholds the fix when no accessor is tagged and none is closest", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(alpha, "A")',
      'Container(beta, "B")',
      'ContainerDb(orders_db, "DB")',
      'Rel(alpha, orders_db, "")',
      'Rel(beta, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders_db");
    expect(fixes).toEqual([]);
    expect(String(warn.mock.calls[0][0])).toBe(
      "fix dbPerService: cannot tell which of alpha, beta owns orders_db — tag the owner repo/relay and re-run",
    );
  });

  it("without a tagged owner, picks the accessor in the DB's own boundary", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'System_Boundary(shop, "Shop") {',
      '  Container(orders, "Orders")',
      '  ContainerDb(orders_db, "Orders DB", "PostgreSQL")',
      "}",
      'System_Boundary(fin, "Finance") {',
      '  Container(billing, "Billing")',
      "}",
      'Rel(orders, orders_db, "reads", "SQL")',
      'Rel(billing, orders_db, "reads", "SQL")',
      "@enduml",
    ].join("\n");
    const { fixes, content } = await pumlFix(puml, "orders_db");
    expect(warn).not.toHaveBeenCalled();
    // billing (alphabetically first) is NOT made the owner.
    expect(content).toContain('Rel(orders, orders_db, "reads", "SQL")');
    expect(content).toContain('Rel(billing, orders, "reads")');
    expect(fixes[0].description).toBe(
      'Redirect access to orders_db through orders (owner inferred: no repo/relay accessor; orders is the closest one, in "shop" — tag it repo/relay to make this explicit)',
    );
  });

  it("without a tagged owner, falls back to an enclosing boundary", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'System_Boundary(shop, "Shop") {',
      '  Container(orders, "Orders")',
      '  Boundary(data, "Data") {',
      '    ContainerDb(orders_db, "Orders DB")',
      "  }",
      "}",
      'Container(billing, "Billing")',
      'Rel(orders, orders_db, "")',
      'Rel(billing, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes, content } = await pumlFix(puml, "orders_db");
    expect(content).toContain('Rel(billing, orders, "")');
    expect(fixes[0].description).toContain(
      'orders is the closest one, in "shop"',
    );
  });

  it("withholds when the closest boundary holds two accessors", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'System_Boundary(shop, "Shop") {',
      '  Container(a, "A")',
      '  Container(b, "B")',
      '  ContainerDb(orders_db, "Orders DB")',
      "}",
      'Rel(a, orders_db, "")',
      'Rel(b, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders_db");
    expect(fixes).toEqual([]);
  });

  it("rewrites every edge from an accessor to the DB, not just the first", async () => {
    vi.spyOn(consola, "info").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(billing, "Billing")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(billing, orders_db, "reads")',
      'Rel(billing, orders_db, "writes")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders_db");
    expect(content).toContain('Rel(billing, orders_repo, "reads")');
    expect(content).toContain('Rel(billing, orders_repo, "writes")');
    expect(content).not.toContain("Rel(billing, orders_db");
  });

  it("emits no warning when only one accessor is tagged", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      "@enduml",
    ].join("\n");
    await pumlFix(puml, "orders_db");
    expect(warn).not.toHaveBeenCalled();
  });

  it("requires both name AND kind=ContainerDb to pick the violated element", async () => {
    // A non-DB element shares its name with the violation — fix should
    // NOT touch it because the rule only redirects DB accessors.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_db, "Imposter")',
      'Container(svc, "Service")',
      'Rel(svc, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders_db");
    expect(fixes).toHaveLength(0);
  });

  it("silently skips a violation whose element is not in the model", async () => {
    const { model } = await loadPumlString(
      ["@startuml", STDLIB, 'ContainerDb(x, "X")', "@enduml"].join("\n"),
    );
    expect(
      dbPerServiceRule.fix!({
        model,
        violations: [
          { target: "ghost", targetKind: "element" as const, message: "" },
        ],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toHaveLength(0);
  });

  it("emits a replace per non-owner accessor when there are three accessors", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'Container(fulfillment, "Fulfillment")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      'Rel(fulfillment, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders_db");
    expect(content).toContain("Rel(payments, orders_repo");
    expect(content).toContain("Rel(fulfillment, orders_repo");
    // Owner's edge stays
    expect(content).toContain('Rel(orders_repo, orders_db, "")');
  });

  it("description names both the db and the chosen owner", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders_db");
    expect(fixes[0].description).toContain("orders_db");
    expect(fixes[0].description).toContain("orders_repo");
  });

  it("emits FixResult per violated db when fixing many at once", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(repo_a, "A", $tags="repo")',
      'Container(repo_b, "B", $tags="repo")',
      'Container(svc1, "S1")',
      'Container(svc2, "S2")',
      'ContainerDb(db_a, "DB A")',
      'ContainerDb(db_b, "DB B")',
      'Rel(repo_a, db_a, "")',
      'Rel(svc1, db_a, "")',
      'Rel(repo_b, db_b, "")',
      'Rel(svc2, db_b, "")',
      "@enduml",
    ].join("\n");
    const { model, source } = await loadPumlString(puml);
    const violations = dbPerServiceRule.check(model);
    const fixes = dbPerServiceRule.fix!({
      model,
      violations,
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(fixes).toHaveLength(2);
    const edits = fixes.flatMap((f) => f.edits);
    const { content } = applyEdits(source, edits);
    expect(content).toContain("Rel(svc1, repo_a");
    expect(content).toContain("Rel(svc2, repo_b");
  });

  it("matches accessors whose tags array contains a repo tag (not requires all)", async () => {
    // `orders_repo` has tags ["legacy", "repo"]. Pin: the includes()
    // semantics on tag membership — without it, the rule would
    // require every ownerTag to be present and miss real repos.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="legacy+repo")',
      'Container(payments, "Payments")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders_db");
    expect(content).toContain("Rel(payments, orders_repo");
  });

  it("only includes accessors that actually reach the db (not random accessors)", async () => {
    // `bystander` doesn't touch orders_db. Pin: it must NOT be
    // considered for owner selection or redirect targets.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'Container(bystander, "Bystander")',
      'ContainerDb(orders_db, "DB")',
      'ContainerDb(other_db, "Other")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "")',
      'Rel(bystander, other_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders_db");
    expect(content).toContain("Rel(payments, orders_repo");
    // bystander's edge to other_db is intact, no spurious redirect.
    expect(content).toContain("Rel(bystander, other_db");
  });

  it("preserves relation tags via the + separator when redirecting", async () => {
    // Pin: `rel.tags.join("+")` — extra tags on the original edge
    // (e.g. `async`) survive the rewrite intact.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Repo", $tags="repo")',
      'Container(payments, "Payments")',
      'ContainerDb(orders_db, "DB")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(payments, orders_db, "", $tags="async")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders_db");
    expect(content).toContain("Rel(payments, orders_repo");
    expect(content).toContain('$tags="async"');
  });

  test.prop([nameArb])("never throws on arbitrary identifiers", async (svc) => {
    const puml = [
      "@startuml",
      STDLIB,
      `Container(${svc}, "S")`,
      'Container(orders_repo, "Repo", $tags="repo")',
      'ContainerDb(orders_db, "DB")',
      `Rel(${svc}, orders_db, "")`,
      'Rel(orders_repo, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    const violations = dbPerServiceRule.check(model);
    expect(() =>
      dbPerServiceRule.fix!({
        model,
        violations,
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).not.toThrow();
  });
});

describe("dbPerServiceRule.fix (structurizr syntax)", () => {
  it("emits structurizr DSL content via FormatSyntax helper", () => {
    const rel = structurizrDslSyntax.relationDecl("payments", "orders_repo", {
      technology: "JDBC",
    });
    expect(rel).toBe('payments -> orders_repo "" "JDBC"');
  });
});

describe("dbPerServiceRule.fix — cross-boundary redirect", () => {
  // examples/violations-demo: orders_db is owned by orders_crud and also
  // read by inventory_api from another context.
  const sharedDb = (extraRels: string[]) =>
    [
      "@startuml",
      STDLIB,
      'System_Boundary(orders, "Orders") {',
      '  Container(orders_api, "Orders API")',
      '  Container(orders_crud, "Orders CRUD", $tags="repo")',
      '  ContainerDb(orders_db, "Orders DB")',
      "}",
      'System_Boundary(inventory, "Inventory") {',
      '  Container(inventory_api, "Inventory API")',
      "}",
      'Rel(orders_api, orders_crud, "")',
      'Rel(orders_crud, orders_db, "")',
      'Rel(inventory_api, orders_db, "reads", "SQL")',
      ...extraRels,
      "@enduml",
    ].join("\n");

  it("routes the foreign accessor through the owning context's API, without the DB protocol", async () => {
    const { fixes, content } = await pumlFix(sharedDb([]), "orders_db");
    expect(fixes[0].description).toBe(
      "Redirect access to orders_db through orders_api",
    );
    expect(content).toContain('Rel(inventory_api, orders_api, "reads")');
    expect(content).not.toContain(
      'Rel(inventory_api, orders_api, "reads", "SQL")',
    );
  });

  it("refuses the redirect when it would close a dependency cycle", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes } = await pumlFix(
      sharedDb(['Rel(orders_api, inventory_api, "")']),
      "orders_db",
    );
    expect(fixes).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("would create a dependency cycle"),
    );
  });
});

describe("dbPerServiceRule.fix — keeps the relation's macro", () => {
  it("rewires a Rel_D without turning it into Rel", async () => {
    const { model, source } = await loadPumlString(
      [
        "@startuml",
        'Container(orders_repo, "Repo", $tags="repo")',
        'Container(billing, "Billing")',
        'ContainerDb(orders_db, "Orders DB")',
        'Rel(orders_repo, orders_db, "SQL")',
        'Rel_D(billing, orders_db, "reads", "SQL")',
        "@enduml",
      ].join("\n"),
    );
    const fixes = dbPerServiceRule.fix!({
      model,
      violations: dbPerServiceRule.check(model),
      syntax: plantumlSyntax,
      options: undefined,
      readSource: () => source,
    });
    const { content } = applyEdits(
      source,
      fixes.flatMap((f) => f.edits),
    );
    expect(content).toContain('Rel_D(billing, orders_repo, "reads")');
  });
});

describe("dbPerServiceRule — transactional outbox relay", () => {
  const outbox = (relayTags: readonly string[], relayName = "outbox_relay") =>
    buildModel([
      { name: "orders", relations: [{ to: "orders_repo" }] },
      { name: "orders_repo", tags: ["repo"], relations: [{ to: "orders_db" }] },
      {
        name: relayName,
        tags: relayTags,
        relations: [{ to: "orders_db" }, { to: "events" }],
      },
      dbSpec(),
      { name: "events", kind: "ContainerQueue" },
    ]);

  it("a relay reading the DB next to its repo doesn't make it shared", () => {
    expect(dbPerServiceRule.check(outbox(["relay"]))).toEqual([]);
    expect(dbPerServiceRule.check(outbox(["Relay"]))).toEqual([]);
    // Recognised by name too.
    expect(dbPerServiceRule.check(outbox([], "ordersRelay"))).toEqual([]);
  });

  test.prop([fc.boolean()])(
    "the relay exemption follows ownerTags",
    (withRelay) => {
      const ownerTags = withRelay ? ["repo", "relay"] : ["repo"];
      expect(
        dbPerServiceRule.check(outbox(["relay"]), { ownerTags }),
      ).toHaveLength(withRelay ? 0 : 1);
    },
  );

  it("the fix doesn't rewire the relay", () => {
    const model = buildModel([
      { name: "orders_repo", tags: ["repo"], relations: [{ to: "orders_db" }] },
      {
        name: "outbox_relay",
        tags: ["relay"],
        relations: [{ to: "orders_db" }],
      },
      { name: "billing", relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    const violations = dbPerServiceRule.check(model);
    expect(violations[0].message).toBe(
      "shared between billing, orders_repo — each database should have a single owner",
    );
    const fixes = dbPerServiceRule.fix!({
      model,
      violations,
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(fixes).toHaveLength(1);
    expect(fixes[0].description).toBe(
      "Redirect access to orders_db through orders_repo",
    );
    expect(fixes[0].edits).toHaveLength(1);
  });
});

describe("dbPerServiceRule — only our own software and databases", () => {
  it("a Person or an external system reaching the DB is not an owner", () => {
    const model = buildModel([
      { name: "admin", kind: "Person", relations: [{ to: "orders_db" }] },
      {
        name: "legacy",
        kind: "System",
        external: true,
        relations: [{ to: "orders_db" }],
      },
      { name: "orders", relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    expect(dbPerServiceRule.check(model)).toEqual([]);
  });

  it("an external database shared by two services is not ours to split", () => {
    const model = buildModel([
      { name: "a", relations: [{ to: "partner_db" }] },
      { name: "b", relations: [{ to: "partner_db" }] },
      { ...dbSpec("partner_db"), external: true },
    ]);
    expect(dbPerServiceRule.check(model)).toEqual([]);
    expect(
      dbPerServiceRule.fix!({
        model,
        violations: [
          { target: "partner_db", targetKind: "element", message: "" },
        ],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });

  it("owner tags match case-insensitively", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes, content } = await pumlFix(
      [
        "@startuml",
        STDLIB,
        'Container(main, "Main", $tags="REPO")',
        'Container(billing, "Billing")',
        'ContainerDb(orders_db, "DB")',
        'Rel(main, orders_db, "")',
        'Rel(billing, orders_db, "")',
        "@enduml",
      ].join("\n"),
      "orders_db",
    );
    expect(fixes[0].description).toBe(
      "Redirect access to orders_db through main",
    );
    expect(content).toContain('Rel(billing, main, "")');
  });
});

describe("dbPerServiceRule.fix — a redirect that is held back", () => {
  it("does not count towards a cycle for the next one", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    // q can't leave d1: s2 around it has the relation too.
    const model = await loadDslString(`workspace {
  !identifiers hierarchical
  model {
    s1 = softwareSystem "S1" {
      p = container "P"
      d1 = container "D1" "" "PostgreSQL" "Database"
    }
    s2 = softwareSystem "S2" {
      q = container "Q"
      d2 = container "D2" "" "PostgreSQL" "Database"
    }
    s1.p -> s1.d1 "own"
    s2.q -> s2.d2 "own"
    s2.q -> s1.d1 "reads"
    s2 -> s1.d1 "reads all"
    s1.p -> s2.d2 "reads"
  }
}`);
    const fixes = dbPerServiceRule.fix!({
      model,
      violations: ["s1.d1", "s2.d2"].map((target) => ({
        target,
        targetKind: "element" as const,
        message: "",
      })),
      syntax: structurizrDslSyntax,
      options: undefined,
    });
    const said = warn.mock.calls.map(([message]) => String(message));
    warn.mockRestore();
    expect(said).toEqual([expect.stringContaining('"s2", which contains')]);
    expect(fixes.flatMap((f) => f.edits)).toEqual([
      expect.objectContaining({ content: 's1.p -> s2.q "reads"' }),
    ]);
  });
});

describe("dbPerService — relations made by a macro", () => {
  it("lists an accessor once per place", async () => {
    const { model } = await loadPumlString(`@startuml
!procedure $readWrite($from, $to)
  Rel($from, $to, "reads")
  Rel($from, $to, "writes")
!endprocedure
Container(orders, "Orders")
Container(billing, "Billing")
ContainerDb(orders_db, "Orders DB")
$readWrite(orders, orders_db)
$readWrite(billing, orders_db)
Rel(billing, orders_db, "deletes")
@enduml
`);
    const [violation] = dbPerServiceRule.check(model);
    expect(
      violation.relatedLocations?.map((r) => [
        r.message,
        r.sourceLocation.start.line,
      ]),
    ).toEqual([
      ["accessor: billing", 10],
      ["accessor: billing", 11],
      ["accessor: orders", 9],
    ]);
  });
});
