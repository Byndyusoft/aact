import { fc, test } from "@fast-check/vitest";
import consola from "consola";

import { plantumlSyntax } from "../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../src/formats/structurizr/syntax";
import { crudRule } from "../../src/rules";
import { applyEdits } from "../../src/rules/lib/applyEdits";
import { loadDslString } from "../helpers/loadDslString";
import { loadPumlString } from "../helpers/loadPumlString";
import type { BoundarySpec, ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const nameArb = fc
  .string({ minLength: 2, maxLength: 8 })
  .filter((s) => /^[a-z][a-z0-9_]*$/.test(s));

const dbSpec = (name = "orders_db", label = "Orders DB"): ElementSpec => ({
  name,
  label,
  kind: "ContainerDb",
});

const buildModel = (elements: ElementSpec[], boundaries?: BoundarySpec[]) =>
  makeModel({ elements, boundaries });

const STDLIB =
  "!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml";

const pumlFix = async (
  puml: string,
  violationElement: string,
  options?: Parameters<typeof crudRule.check>[1],
) => {
  const { model, source } = await loadPumlString(puml);
  const fixes = crudRule.fix!({
    model,
    violations: [
      { target: violationElement, targetKind: "element" as const, message: "" },
    ],
    syntax: plantumlSyntax,
    options,
    readSource: () => source,
  });
  const edits = fixes.flatMap((f) => f.edits);
  const { content } = applyEdits(source, edits);
  return { fixes, content };
};

describe("crudRule.check", () => {
  it("no violation when only repo accesses DB", () => {
    const model = buildModel([
      { name: "orders_repo", tags: ["repo"], relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    expect(crudRule.check(model)).toHaveLength(0);
  });

  it("violation when non-repo accesses DB", () => {
    const model = buildModel([
      { name: "orders", relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    const v = crudRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].target).toBe("orders");
    expect(v[0].message).toMatch(/repo/);
  });

  it("treats ComponentDb the same as ContainerDb (direct-access detection)", () => {
    // The C4 stdlib has both `ContainerDb` (level-2) and
    // `ComponentDb` (level-3) for data stores; the rule must fire
    // on either when a non-repo accesses one directly.
    const model = buildModel([
      { name: "orders", relations: [{ to: "comp_db" }] },
      { name: "comp_db", kind: "ComponentDb" },
    ]);
    const v = crudRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].target).toBe("orders");
  });

  it("repos may access ComponentDb without violation, but not non-DB elements", () => {
    // Inverse direction: a repo accessing a ComponentDb is fine
    // (it's a DB). Accessing something else fires the rule.
    const model = buildModel([
      {
        name: "user_repo",
        tags: ["repo"],
        relations: [{ to: "user_comp_db" }, { to: "other_svc" }],
      },
      { name: "user_comp_db", kind: "ComponentDb" },
      { name: "other_svc" },
    ]);
    const v = crudRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/non-database/);
  });

  it("violation when repo has non-DB dependencies", () => {
    const model = buildModel([
      {
        name: "orders_repo",
        tags: ["repo"],
        relations: [{ to: "orders_db" }, { to: "other_service" }],
      },
      dbSpec(),
      { name: "other_service" },
    ]);
    const v = crudRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/non-database/);
  });

  it("respects repoTags option", () => {
    const model = buildModel([
      { name: "orders_dao", tags: ["dao"], relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    expect(crudRule.check(model, { repoTags: ["dao"] })).toHaveLength(0);
  });
});

describe("crudRule.fix — non-repo accesses DB", () => {
  it("returns empty for empty violations", () => {
    const model = buildModel([]);
    expect(
      crudRule.fix!({
        model,
        violations: [],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });

  it("redirects accessor through an existing tagged repo", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'Container(orders_repo, "Orders Repo", $tags="repo")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      'Rel(orders_repo, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    expect(content).toContain("Rel(orders, orders_repo");
    expect(content).not.toMatch(/Rel\(orders, orders_db,\s*""\)/);
  });

  it("redirects through a name-pattern-matched repo and promotes its tag", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'Container(orders_repo, "Orders Repo")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      'Rel(orders_repo, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    // Existing repo is tagged in place with the canonical $tags="repo".
    expect(content).toContain(
      'Container(orders_repo, "Orders Repo", $tags="repo")',
    );
    expect(content).toContain("Rel(orders, orders_repo");
  });

  it("creates a new repo when none exists", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    expect(content).toContain("Container(orders_repo,");
    expect(content).toContain('$tags="repo"');
    expect(content).toContain("Rel(orders_repo, orders_db");
    expect(content).toContain("Rel(orders, orders_repo");
    expect(content).not.toMatch(/Rel\(orders, orders_db,\s*""\)/);
  });

  it("derives the new repo's label from the DB name (strip `_db`, capitalise)", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(svc, "Service")',
      'ContainerDb(payment_db, "Payment DB")',
      'Rel(svc, payment_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "svc");
    expect(content).toContain('Container(payment_repo, "Payment Repo"');
  });

  it("strips Database suffix in camelCase identifiers", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(svc, "Service")',
      'ContainerDb(paymentDatabase, "Payment DB")',
      'Rel(svc, paymentDatabase, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "svc");
    expect(content).toContain("Container(paymentRepo,");
  });

  it("auto-detects camelCase and uses Repo suffix", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orderService, "Service")',
      'ContainerDb(ordersDb, "DB")',
      'Rel(orderService, ordersDb, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orderService");
    expect(content).toContain("Container(ordersRepo,");
  });

  it("skips and warns when the derived repo name already exists as something else", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'Container(orders_repo, "Pre-existing")',
      'ContainerDb(orders_db, "Orders DB")',
      // `orders_repo` does NOT touch orders_db — name collision but not
      // a usable repo. crud-fix should refuse to clobber it.
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders");
    expect(fixes).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
  });

  it("emits cross-boundary warning when no existing repo and accessor differs from db's boundary", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const puml = [
      "@startuml",
      STDLIB,
      'Container_Boundary(svc_boundary, "Svc") {',
      '  Container(svc, "Service")',
      "}",
      'Container_Boundary(db_boundary, "DB") {',
      '  ContainerDb(orders_db, "Orders DB")',
      "}",
      'Rel(svc, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "svc");
    expect(fixes).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain("fix crud");
    expect(msg).toContain("cross-boundary");
    expect(msg).toContain("svc");
    expect(msg).toContain("orders_db");
  });

  it('tags every FixResult with rule="crud" and a human-readable description', async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders");
    expect(fixes).toHaveLength(1);
    expect(fixes[0].ruleId).toBe("crud");
    expect(fixes[0].description).toContain("orders");
    expect(fixes[0].description).toContain("orders_db");
  });

  it("ignores non-db outbound relations when scoping fix", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Container(audit, "Audit Bus")',
      'Rel(orders, orders_db, "")',
      'Rel(orders, audit, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    // The audit edge stays untouched
    expect(content).toContain('Rel(orders, audit, "")');
  });

  it('falls back to "repo" tag when ownerTags is an empty array', async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders", { repoTags: [] });
    expect(content).toContain('$tags="repo"');
  });

  it("uses the first repoTag as the new repo's tag when ownerTags is custom", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders", { repoTags: ["dao"] });
    expect(content).toContain('$tags="dao"');
  });
});

describe("crudRule.fix — repo with non-DB deps", () => {
  it("reports the dependency but offers no fix — deleting it would lose a fact", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_repo, "Orders Repo", $tags="repo")',
      'ContainerDb(orders_db, "Orders DB")',
      'Container(audit, "Audit Bus")',
      'Rel(orders_repo, orders_db, "")',
      'Rel(orders_repo, audit, "")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    const violations = crudRule.check(model);
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain("non-database dependencies: audit");
    const { fixes, content } = await pumlFix(puml, "orders_repo");
    expect(fixes).toEqual([]);
    expect(content).toContain("Rel(orders_repo, audit");
  });
});

describe("crudRule.fix — repo discovery", () => {
  it("ignores an untagged container that does not match name patterns", async () => {
    // `helper` is not a repo by tag or by name. Pin: crud must NOT
    // pick it as a redirect target — should create a fresh repo.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'Container(helper, "Helper")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      'Rel(helper, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    // A fresh orders_repo container should be created (not redirect through helper).
    expect(content).toContain("Container(orders_repo,");
    expect(content).not.toContain("Rel(orders, helper");
  });

  it("requires the candidate repo to actually reach the same db", async () => {
    // `unrelated_repo` is repo-tagged but talks to a DIFFERENT db. Pin:
    // crud must NOT redirect orders → unrelated_repo for orders_db
    // accesses; it has to create a fresh repo.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'Container(unrelated_repo, "Unrelated Repo", $tags="repo")',
      'ContainerDb(orders_db, "Orders DB")',
      'ContainerDb(other_db, "Other DB")',
      'Rel(orders, orders_db, "")',
      'Rel(unrelated_repo, other_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    expect(content).toContain("Container(orders_repo,");
    expect(content).not.toContain("Rel(orders, unrelated_repo");
  });

  it("does not consider the accessor itself when scanning for an existing repo", async () => {
    // Pin: `c !== accessor` guard — without it, a service that already
    // touches its own db could be "rescued" by pointing at itself.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    expect(content).toContain("Container(orders_repo,");
    expect(content).not.toMatch(/Rel\(orders, orders,/);
  });
});

describe("crudRule.fix — edge cases", () => {
  it("silently skips a violation that names a non-existent element", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'ContainerDb(orders_db, "Orders DB")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    expect(
      crudRule.fix!({
        model,
        violations: [
          { target: "ghost", targetKind: "element" as const, message: "" },
        ],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toHaveLength(0);
  });

  it("description names the route the fix creates", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(puml, "orders");
    expect(fixes[0].description).toBe(
      "Route orders → orders_db via new repo orders_repo",
    );
  });

  it("keeps the DB protocol on repo → db, not on the rewired service edge", async () => {
    // Regression: the rewired accessor edge inherited "SQL", so the model
    // claimed a service called its repo over SQL.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Orders Service")',
      'ContainerDb(orders_db, "Orders DB")',
      'Rel(orders, orders_db, "reads", "SQL")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    expect(content).toContain('Rel(orders_repo, orders_db, "reads", "SQL")');
    expect(content).toContain('Rel(orders, orders_repo, "reads")');
    expect(content).not.toMatch(/Rel\(orders, orders_repo, "reads", "SQL"\)/);
  });

  describe("cross-boundary redirect", () => {
    // examples/violations-demo: inventory_api reads the Orders DB directly.
    // The fix routes it through the Orders context's public API — unless
    // that API already calls inventory_api, where the rewire is a cycle.
    const contexts = (extraRels: string[]) =>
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
        'Rel(inventory_api, orders_db, "", "SQL")',
        ...extraRels,
        "@enduml",
      ].join("\n");

    it("routes through the owning context's API", async () => {
      const { fixes, content } = await pumlFix(contexts([]), "inventory_api");
      expect(fixes[0].description).toBe(
        "Route inventory_api → orders_db via orders_api",
      );
      expect(content).toContain('Rel(inventory_api, orders_api, "")');
    });

    it("refuses the redirect when it would close a dependency cycle", async () => {
      const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
      const { fixes } = await pumlFix(
        contexts(['Rel(orders_api, inventory_api, "")']),
        "inventory_api",
      );
      expect(fixes).toHaveLength(0);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("would create a dependency cycle"),
      );
    });
  });

  // Note: `relationDecl(from, to, tech)` currently emits `tech` in
  // C4-PUML positional 3 (label slot), conflating description and
  // technology. That's a pre-existing FormatSyntax shortcoming
  // independent of the range-edit refactor — track separately so we
  // can split the helper into `description` + `technology` params.

  test.prop([nameArb])(
    "never throws for arbitrary service identifiers",
    async (svc) => {
      const puml = [
        "@startuml",
        STDLIB,
        `Container(${svc}, "Service")`,
        'ContainerDb(orders_db, "Orders DB")',
        `Rel(${svc}, orders_db, "")`,
        "@enduml",
      ].join("\n");
      const { model } = await loadPumlString(puml);
      const v = crudRule.check(model);
      expect(() =>
        crudRule.fix!({
          model,
          violations: v,
          syntax: plantumlSyntax,
          options: undefined,
        }),
      ).not.toThrow();
    },
  );
});

describe("crudRule.fix — UTF-16 offset semantics", () => {
  it("rewires correctly when source contains cyrillic and emoji before the edit point", async () => {
    // Regression: SourcePosition.offset is a UTF-16 code unit index,
    // not a UTF-8 byte offset. If `applyEdits` ever switched to
    // byte-based slicing (Buffer.from(...).slice), multibyte
    // characters BEFORE the edited line would shift the offsets and
    // the splice would land mid-glyph. Pin: cyrillic + emoji labels
    // round-trip cleanly through `--fix` rewrite.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders, "Сервис заказов 📦")',
      'ContainerDb(orders_db, "База данных 💾")',
      'Rel(orders, orders_db, "читает")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "orders");
    // Original labels survive byte-for-byte.
    expect(content).toContain('Container(orders, "Сервис заказов 📦")');
    expect(content).toContain('ContainerDb(orders_db, "База данных 💾")');
    // New repo container injected.
    expect(content).toContain("Container(orders_repo,");
    // Original Rel was rewired (not duplicated, not corrupted).
    expect(content).not.toMatch(/Rel\(orders, orders_db,\s*"читает"\)/);
    expect(content).toContain("Rel(orders, orders_repo");
  });
});

describe("crudRule.fix (structurizr syntax)", () => {
  it("emits structurizr DSL content via FormatSyntax helper", () => {
    // Synth model has no sourceLocation → fix returns no edits. The
    // syntax helper itself is what we pin here — actual fix path is
    // covered end-to-end by PUML tests above; structurizr in-place
    // editing uses the same applier.
    const decl = structurizrDslSyntax.containerDecl({
      name: "orders_repo",
      label: "Orders Repo",
      kind: "Container",
      external: false,
      description: "",
      tags: ["repo"],
      relations: [],
    });
    expect(decl).toContain('orders_repo = container "Orders Repo"');
    expect(decl).toContain('tags "repo"');
    const rel = structurizrDslSyntax.relationDecl("orders", "orders_repo", {
      technology: "PostgreSQL",
    });
    expect(rel).toBe('orders -> orders_repo "" "PostgreSQL"');
  });
});

describe("crudRule — outbox relay", () => {
  const relayModel = () =>
    buildModel([
      {
        name: "orders_relay",
        tags: ["relay"],
        relations: [{ to: "orders_db" }, { to: "events" }, { to: "billing" }],
      },
      dbSpec(),
      { name: "events", kind: "ContainerQueue" },
      { name: "billing" },
    ]);

  it("lets a relay publish to a queue, still flags other non-DB deps", () => {
    const v = crudRule.check(relayModel());
    expect(v).toHaveLength(1);
    expect(v[0].message).toContain("non-database dependencies: billing");
    expect(v[0].message).not.toContain("events");
  });

  it("a relay publishing only to a queue is clean (ComponentQueue too)", () => {
    const model = buildModel([
      {
        name: "orders_relay",
        tags: ["relay"],
        relations: [{ to: "orders_db" }, { to: "events" }],
      },
      dbSpec(),
      { name: "events", kind: "ComponentQueue" },
    ]);
    expect(crudRule.check(model)).toHaveLength(0);
  });

  it("a repo (not relay) publishing to a queue is still flagged", () => {
    const model = buildModel([
      {
        name: "orders_repo",
        tags: ["repo"],
        relations: [{ to: "orders_db" }, { to: "events" }],
      },
      dbSpec(),
      { name: "events", kind: "ContainerQueue" },
    ]);
    expect(crudRule.check(model)).toHaveLength(1);
  });

  it("a relay's queue edge is allowed, its other dependencies are reported", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(orders_relay, "Relay", $tags="relay")',
      'ContainerDb(orders_db, "Orders DB")',
      'ContainerQueue(events, "Events")',
      'Container(billing, "Billing")',
      'Rel(orders_relay, orders_db, "")',
      'Rel(orders_relay, events, "publishes")',
      'Rel(orders_relay, billing, "")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    const [violation] = crudRule.check(model);
    expect(violation.message).toContain("dependencies: billing —");
    expect(violation.message).not.toContain("events");
  });
});

describe("crudRule.fix — new repo level", () => {
  it("creates a Component repo next to a ComponentDb", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Component(api, "API")',
      'ComponentDb(orders_db, "Orders DB")',
      'Rel(api, orders_db, "reads", "SQL")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "api");
    expect(content).toContain(
      'Component(orders_repo, "Orders Repo", $tags="repo")',
    );
    const { model } = await loadPumlString(content);
    expect(model.elements.orders_repo?.kind).toBe("Component");
    expect(crudRule.check(model)).toHaveLength(0);
  });
});

describe("crudRule.fix — tagging an existing repo in place", () => {
  it("withholds the fix with a warning when the source can't be read", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { model } = await loadPumlString(
      [
        "@startuml",
        STDLIB,
        'Container(orders, "Orders Service")',
        'Container(orders_repo, "Orders Repo")',
        'ContainerDb(orders_db, "Orders DB")',
        'Rel(orders, orders_db, "")',
        'Rel(orders_repo, orders_db, "")',
        "@enduml",
      ].join("\n"),
    );
    const fixes = crudRule.fix!({
      model,
      violations: [{ target: "orders", targetKind: "element", message: "" }],
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(fixes).toHaveLength(0);
    expect(String(warn.mock.calls[0][0])).toMatch(
      /^fix crud: cannot tag "orders_repo" as repo in place/,
    );
  });

  it("keeps the DSL repo's nested relationship and properties", async () => {
    const dsl = [
      "workspace {",
      "  model {",
      '    api = container "API"',
      '    orders_repository = container "Orders Repository" {',
      '      description "legacy repo"',
      "      properties {",
      '        "owner" "team-a"',
      "      }",
      '      this -> orders_db "reads" "SQL"',
      "    }",
      '    orders_db = container "Orders DB" "" "PostgreSQL"',
      '    api -> orders_db "reads" "SQL"',
      "  }",
      "}",
      "",
    ].join("\n");
    const model = await loadDslString(dsl);
    const fixes = crudRule.fix!({
      model,
      violations: crudRule.check(model),
      syntax: structurizrDslSyntax,
      options: undefined,
      readSource: () => dsl,
    });
    const { content } = applyEdits(
      dsl,
      fixes.flatMap((f) => f.edits),
    );
    const after = await loadDslString(content);
    const repo = after.elements.orders_repository;
    expect(repo.tags).toContain("repo");
    expect(repo.properties).toEqual({ owner: "team-a" });
    expect(repo.relations.map((r) => r.to)).toEqual(["orders_db"]);
    expect(after.elements.api.relations.map((r) => r.to)).toEqual([
      "orders_repository",
    ]);
    expect(crudRule.check(after)).toHaveLength(0);
  });
});

describe("crudRule.fix — Structurizr !identifiers hierarchical", () => {
  it("declares the new repo by its local id and wires it so the reload resolves", async () => {
    const dsl = [
      "workspace {",
      "  !identifiers hierarchical",
      "  model {",
      '    shop = softwareSystem "Shop" {',
      '      api = container "API"',
      '      ordersDb = container "Orders DB" "" "PostgreSQL"',
      '      api -> ordersDb "reads" "SQL"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    const model = await loadDslString(dsl);
    const violations = crudRule.check(model);
    expect(violations.map((v) => v.target)).toEqual(["shop.api"]);
    const fixes = crudRule.fix!({
      model,
      violations,
      syntax: structurizrDslSyntax,
      options: undefined,
    });
    const { content } = applyEdits(
      dsl,
      fixes.flatMap((f) => f.edits),
    );
    expect(content).toContain('ordersRepo = container "Orders Repo"');
    expect(content).not.toContain("shop.ordersRepo =");
    expect(content).not.toContain("Shop.");

    const after = await loadDslString(content);
    expect(Object.keys(after.elements).sort()).toEqual([
      "shop.api",
      "shop.ordersDb",
      "shop.ordersRepo",
    ]);
    expect(after.elements["shop.api"].relations.map((r) => r.to)).toEqual([
      "shop.ordersRepo",
    ]);
    expect(
      after.elements["shop.ordersRepo"].relations.map((r) => r.to),
    ).toEqual(["shop.ordersDb"]);
    expect(crudRule.check(after)).toHaveLength(0);
  });
});

// The whole crud pass over every violation, as the CLI runs it.
const pumlFixAll = async (body: readonly string[]) => {
  const { model, source } = await loadPumlString(
    ["@startuml", ...body, "@enduml", ""].join("\n"),
  );
  const fixes = crudRule.fix!({
    model,
    violations: crudRule.check(model),
    syntax: plantumlSyntax,
    options: undefined,
    readSource: () => source,
  });
  const { content } = applyEdits(
    source,
    fixes.flatMap((f) => f.edits),
  );
  const after = await loadPumlString(content);
  return { fixes, content, remaining: crudRule.check(after.model) };
};

describe("crudRule.fix — a relation written inside the database", () => {
  it("declares the repo before it, as Structurizr reads names in order", async () => {
    const dsl = [
      "workspace {",
      "  model {",
      '    shop = softwareSystem "Shop" {',
      '      api = container "API"',
      '      jobs = container "Jobs"',
      '      db = container "DB" "" "PostgreSQL" {',
      '        api -> this "Reads" "SQL"',
      "      }",
      '      jobs -> db "Cleans up"',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    const model = await loadDslString(dsl);
    const fixes = crudRule.fix!({
      model,
      violations: crudRule.check(model),
      syntax: structurizrDslSyntax,
      options: undefined,
      readSource: () => dsl,
    });
    const edits = new Map(
      fixes.flatMap((f) => f.edits).map((e) => [JSON.stringify(e), e]),
    );
    const { content, conflicts } = applyEdits(dsl, [...edits.values()]);
    expect(conflicts).toEqual([]);
    expect(content.split("\n").slice(4, 16)).toEqual([
      '      jobs = container "Jobs"',
      '      db_repo = container "Db Repo" {',
      '          tags "repo"',
      "      }",
      '      db = container "DB" "" "PostgreSQL" {',
      '        api -> db_repo "Reads"',
      "      }",
      '      db_repo -> db "Reads" "SQL"',
      '      jobs -> db_repo "Cleans up"',
      "    }",
      "  }",
      "}",
    ]);
    expect(crudRule.check(await loadDslString(content))).toEqual([]);
  });
});

describe("crudRule.fix — one pass converges", () => {
  it("a repo's non-db dependency stays, so a redirect that would cycle with it is withheld", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { content, remaining } = await pumlFixAll([
      'Container(svc, "Svc")',
      'ContainerDb(db, "DB")',
      'Container(store, "Store", $tags="repo")',
      'Rel(store, db, "r")',
      'Rel(svc, db, "q")',
      'Rel(store, svc, "x")',
    ]);
    expect(content).toContain('Rel(store, svc, "x")');
    expect(content).toContain('Rel(svc, db, "q")');
    expect(remaining.map((v) => v.target).toSorted()).toEqual(["store", "svc"]);
    expect(consola.warn).toHaveBeenCalledWith(
      expect.stringContaining("dependency cycle"),
    );
  });

  it("two accessors of one DB share the repo the pass creates", async () => {
    const { content, remaining } = await pumlFixAll([
      'Container(a, "A")',
      'Container(b, "B")',
      'ContainerDb(db, "DB")',
      'Rel(a, db, "reads")',
      'Rel(b, db, "writes")',
    ]);
    expect(remaining).toEqual([]);
    expect(content.match(/Container\(db_repo/g)).toHaveLength(1);
    expect(content).toContain('Rel(a, db_repo, "reads")');
    expect(content).toContain('Rel(b, db_repo, "writes")');
  });

  it("a cross-context accessor goes to the API of a context that gets a repo this pass", async () => {
    const { content, remaining } = await pumlFixAll([
      'System_Boundary(a, "A") {',
      '  Container(x, "X")',
      "}",
      'System_Boundary(b, "B") {',
      '  Container(api, "API")',
      '  ContainerDb(db, "DB")',
      "}",
      'Rel(x, db, "reads")',
      'Rel(api, db, "rw")',
    ]);
    expect(remaining).toEqual([]);
    expect(content).toContain('Rel(x, api, "reads")');
    expect(content).toContain('  Container(db_repo, "Db Repo", $tags="repo")');
  });

  it("keeps a layout macro and indents the new repo like its DB", async () => {
    const { content } = await pumlFixAll([
      'System_Boundary(b, "B") {',
      '  Container(svc, "Svc")',
      '  ContainerDb(db, "DB")',
      "}",
      'Rel_U(svc, db, "q", "SQL")',
    ]);
    expect(content).toContain('Rel_U(svc, db_repo, "q")');
    expect(content).toContain(
      '  ContainerDb(db, "DB")\n  Container(db_repo, "Db Repo", $tags="repo")\n  Rel(db_repo, db, "q", "SQL")\n',
    );
  });
});

describe("crudRule.fix — cross-context targets are services, not stores", () => {
  it("never routes DB access to a queue or a repo recognised by name", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes } = await pumlFixAll([
      'System_Boundary(a, "A") {',
      '  Container(svc, "Svc")',
      "}",
      'System_Boundary(b, "B") {',
      '  ContainerDb(db, "DB")',
      '  Container(relay, "Relay", $tags="relay")',
      '  Container(orders_store, "Store")',
      '  ContainerQueue(q, "Events")',
      "}",
      'Rel(relay, db, "r")',
      'Rel(relay, q, "publish")',
      'Rel(orders_store, db, "r")',
      'Rel(svc, db, "reads", "SQL")',
    ]);
    expect(fixes.filter((f) => f.description.includes("svc"))).toEqual([]);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain("no public API");
  });
});

describe("crudRule — only our own software and databases", () => {
  it("ignores a Person, an external system and an external database", () => {
    const model = buildModel([
      { name: "admin", kind: "Person", relations: [{ to: "orders_db" }] },
      {
        name: "legacy",
        kind: "System",
        external: true,
        relations: [{ to: "orders_db" }],
      },
      { name: "orders", relations: [{ to: "partner_db" }] },
      { ...dbSpec("partner_db"), external: true },
      dbSpec(),
    ]);
    expect(crudRule.check(model)).toEqual([]);
  });

  it("an external repo-looking system with other deps is not checked", () => {
    const model = buildModel([
      {
        name: "vendor_repo",
        external: true,
        relations: [{ to: "orders_db" }, { to: "x" }],
      },
      { name: "x" },
      dbSpec(),
    ]);
    expect(crudRule.check(model)).toEqual([]);
  });
});

describe("crudRule — tags match case-insensitively", () => {
  test.prop([fc.constantFrom("Repo", "REPO", "repo", "Relay")])(
    "a %s-tagged container may access the database",
    (tag) => {
      const model = buildModel([
        { name: "svc", tags: [tag], relations: [{ to: "orders_db" }] },
        dbSpec(),
      ]);
      expect(crudRule.check(model)).toEqual([]);
    },
  );

  it("a custom repoTag matches in any case too", () => {
    const model = buildModel([
      { name: "svc", tags: ["DAO"], relations: [{ to: "orders_db" }] },
      dbSpec(),
    ]);
    expect(crudRule.check(model, { repoTags: ["dao"] })).toEqual([]);
  });
});

describe("crudRule — relay role follows repoTags", () => {
  // `orders_relay` is a relay by name only while `relay` is a role tag.
  test.prop([fc.boolean()])(
    "a *_relay container counts as a relay iff relay is a repoTag",
    (withRelay) => {
      const model = buildModel([
        { name: "orders_relay", relations: [{ to: "orders_db" }] },
        dbSpec(),
      ]);
      const repoTags = withRelay ? ["repo", "relay"] : ["repo"];
      expect(crudRule.check(model, { repoTags })).toHaveLength(
        withRelay ? 0 : 1,
      );
    },
  );
});

describe("crudRule — duplicate relations", () => {
  it("names each database once", () => {
    const model = buildModel([
      {
        name: "orders",
        relations: [{ to: "orders_db" }, { to: "orders_db" }],
      },
      dbSpec(),
    ]);
    const [v] = crudRule.check(model);
    expect(v.message).toBe(
      "directly accesses database orders_db — add a repo or relay",
    );
    expect(v.relatedLocations).toHaveLength(1);
  });

  it("names each non-db dependency of a repo once", () => {
    const model = buildModel([
      {
        name: "orders_repo",
        relations: [{ to: "orders_db" }, { to: "pay" }, { to: "pay" }],
      },
      { name: "pay" },
      dbSpec(),
    ]);
    const [v] = crudRule.check(model);
    expect(v.message).toContain("dependencies: pay —");
    expect(v.relatedLocations).toHaveLength(1);
  });

  it("describes the fix route once", async () => {
    const { fixes } = await pumlFix(
      [
        "@startuml",
        STDLIB,
        'Container(orders, "Orders")',
        'ContainerDb(orders_db, "DB")',
        'Rel(orders, orders_db, "reads", "SQL")',
        'Rel(orders, orders_db, "writes", "SQL")',
        "@enduml",
      ].join("\n"),
      "orders",
    );
    expect(fixes[0].description).toBe(
      "Route orders → orders_db via new repo orders_repo",
    );
  });
});

describe("crudRule.fix — same context across nested boundaries", () => {
  it("creates a repo for a DB in a nested boundary of the accessor's system", async () => {
    const { content, remaining } = await pumlFixAll([
      'System_Boundary(shop, "Shop") {',
      '  Container(orders, "Orders")',
      '  Boundary(data, "Data layer") {',
      '    ContainerDb(orders_db, "Orders DB")',
      "  }",
      "}",
      'Rel(orders, orders_db, "reads", "SQL")',
    ]);
    expect(remaining).toEqual([]);
    expect(content).toContain("Container(orders_repo");
    expect(content).toContain('Rel(orders, orders_repo, "reads")');
  });

  it("systems inside one enterprise are still separate contexts", async () => {
    vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes } = await pumlFixAll([
      'Enterprise_Boundary(ent, "Ent") {',
      '  System_Boundary(shop, "Shop") {',
      '    ContainerDb(orders_db, "Orders DB")',
      "  }",
      '  System_Boundary(fin, "Finance") {',
      '    Container(billing, "Billing")',
      "  }",
      "}",
      'Rel(billing, orders_db, "reads")',
    ]);
    expect(fixes).toEqual([]);
    expect(consola.warn).toHaveBeenCalledWith(
      expect.stringContaining("cross-boundary with no existing repo"),
    );
  });
});

describe("crudRule.fix — which existing repo", () => {
  it("never routes an accessor through a relay", async () => {
    const { content } = await pumlFixAll([
      'Container(outbox_relay, "Relay", $tags="relay")',
      'Container(svc, "Svc")',
      'ContainerDb(a, "A")',
      'ContainerQueue(events, "Events")',
      'Rel(outbox_relay, a, "reads outbox")',
      'Rel(outbox_relay, events, "publishes")',
      'Rel(svc, a, "x")',
    ]);
    expect(content).not.toContain("Rel(svc, outbox_relay");
    expect(content).toContain('Rel(svc, a_repo, "x")');
  });

  it("prefers a tagged repo over one recognised by name", async () => {
    const { content } = await pumlFixAll([
      'Container(a_store, "Cache-ish store")',
      'Container(main, "Main", $tags="repo")',
      'Container(svc, "Svc")',
      'ContainerDb(a, "A")',
      'Rel(a_store, a, "r")',
      'Rel(main, a, "rw")',
      'Rel(svc, a, "x")',
    ]);
    expect(content).toContain('Rel(svc, main, "x")');
  });

  it("falls back to a name-matched repo and tags it", async () => {
    const { content, remaining } = await pumlFixAll([
      'Container(a_store, "Store")',
      'Container(svc, "Svc")',
      'ContainerDb(a, "A")',
      'Rel(a_store, a, "r")',
      'Rel(svc, a, "x")',
    ]);
    expect(remaining).toEqual([]);
    expect(content).toContain('Rel(svc, a_store, "x")');
    expect(content).toContain('Container(a_store, "Store", $tags="repo")');
  });
});

describe("crudRule.fix — a redirect that is held back", () => {
  it("does not count towards a cycle for the next one", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    // q can't leave d1: s2 around it has the relation too.
    const model = await loadDslString(`workspace {
  !identifiers hierarchical
  model {
    s1 = softwareSystem "S1" {
      p = container "P"
      r1 = container "R1" "" "" "repo"
      d1 = container "D1" "" "PostgreSQL" "Database"
    }
    s2 = softwareSystem "S2" {
      q = container "Q"
      r2 = container "R2" "" "" "repo"
      d2 = container "D2" "" "PostgreSQL" "Database"
    }
    s1.r1 -> s1.d1 "own"
    s2.r2 -> s2.d2 "own"
    s1.p -> s1.r1 "calls"
    s2.q -> s2.r2 "calls"
    s2.q -> s1.d1 "reads"
    s2 -> s1.d1 "reads all"
    s1.p -> s2.d2 "reads"
  }
}`);
    const fixes = crudRule.fix!({
      model,
      violations: ["s2.q", "s1.p"].map((target) => ({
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
