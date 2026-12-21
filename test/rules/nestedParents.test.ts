import consola from "consola";

import { analyzeArchitecture } from "../../src/analyze";
import { parseSource } from "../../src/formats/structurizr/parser";
import { structurizrDslSyntax } from "../../src/formats/structurizr/syntax";
import type { Model } from "../../src/model";
import { ruleRegistry } from "../../src/rules/registry";
import type { Violation } from "../../src/rules/types";

// Rules on relations written on a system or container that has nested
// elements. The point: describing a container in more detail must not
// make its violations go away.

const load = (dsl: string): Model => {
  const { model, parseErrors } = parseSource(
    `workspace {\nmodel {\n${dsl}\n}\n}`,
    "w.dsl",
  );
  expect(parseErrors).toEqual([]);
  return model;
};

const run = (rule: string, dsl: string, options?: object): Violation[] => [
  ...ruleRegistry.find((r) => r.name === rule)!.check(load(dsl), options),
];

const SHOP = (api: string, extra = "") => `
  stripe = softwareSystem "Stripe" { tags "External" }
  shop = softwareSystem "Shop" {
    api = container "API" ${api}
    web = container "Web"
    db = container "DB" "" "PostgreSQL"
  }
  ${extra}`;
const LEAF = SHOP("");
const DETAILED = SHOP(`{ ctl = component "Controller" }`);

describe("adding a component to a container keeps its violations", () => {
  it.each([
    ["crud", "api -> db"],
    ["acl", "api -> stripe"],
    ["acyclic", "api -> web\nweb -> api"],
    ["dbPerService", "api -> db\nweb -> db"],
  ])("%s", (rule, relations) => {
    const words = (found: Violation[]) =>
      found.map((v) => v.message.split(/[ ,]+/).toSorted());
    // Cycles and owners may be listed starting from another member.
    const before = run(rule, LEAF + relations);
    expect(before).toHaveLength(1);
    expect(run(rule, DETAILED + relations)).toHaveLength(1);
    if (rule !== "acyclic") {
      expect(words(run(rule, DETAILED + relations))).toEqual(words(before));
    }
  });

  it("apiGateway", () => {
    const relations = `api -> stripe "Pays" "HTTPS"`;
    for (const component of ["", `{ c = component "C" }`]) {
      const dsl = SHOP(`${component || "{ "} ${component ? "" : "}"}`);
      expect(
        run(
          "apiGateway",
          dsl.replace('"API"', '"API" "" "" "acl"') + relations,
        ),
      ).toHaveLength(1);
    }
  });
});

describe("crud on a container with components", () => {
  it("reports it as a boundary", () => {
    const [violation] = run("crud", `${DETAILED} api -> db "SQL"`);
    expect(violation).toMatchObject({
      target: "api",
      targetKind: "boundary",
      message: expect.stringContaining("directly accesses database db"),
      sourceLocation: expect.objectContaining({ file: "w.dsl" }),
    });
  });

  it("reports the component instead when the relation is detailed", () => {
    const found = run("crud", `${DETAILED} api -> db\nctl -> db`);
    expect(found.map((v) => v.target)).toEqual(["ctl"]);
  });

  it("trusts a repository inside, whatever it is called", () => {
    const inside = SHOP(`{ ordersKeeper = component "Orders" }`);
    expect(run("crud", `${inside} api -> db`)).toHaveLength(1);
    expect(
      run("crud", `${inside} api -> db`, { repoNamePatterns: ["*Keeper"] }),
    ).toEqual([]);
  });

  it("says a repo may not call a service, but may use a store with parts", () => {
    const repo = SHOP(
      `{ ctl = component "C" }`,
      `ordersRepo = softwareSystem "Orders Repo"
       cache = softwareSystem "Cache" { part = container "Part" }`,
    );
    expect(run("crud", `${repo} ordersRepo -> cache`)).toEqual([]);
    const found = run("crud", `${repo} ordersRepo -> api`);
    expect(found[0].message).toContain("non-database dependencies: api");
    expect(found[0].relatedLocations).toHaveLength(1);
  });
});

describe("acl and nested elements", () => {
  it("finds an external system described with its containers", () => {
    const dsl = `
      stripe = softwareSystem "Stripe" {
        tags "External"
        pay = container "Pay"
      }
      api = softwareSystem "API"
      api -> stripe`;
    expect(run("acl", dsl)[0]).toMatchObject({
      target: "api",
      targetKind: "element",
      relatedLocations: [expect.anything()],
    });
  });

  it("trusts an ACL among the nested elements", () => {
    const inside = SHOP(`{ stripeGate = component "Gate" }`);
    expect(run("acl", `${inside} api -> stripe`)).toHaveLength(1);
    expect(
      run("acl", `${inside} api -> stripe`, { namePatterns: ["*Gate"] }),
    ).toEqual([]);
  });

  it("checks a system with containers too", () => {
    const found = run("acl", `${LEAF} shop -> stripe`);
    expect(found.map((v) => [v.target, v.targetKind])).toEqual([
      ["shop", "boundary"],
    ]);
  });
});

const TWO_SYSTEMS = `
  a = softwareSystem "A" { a1 = container "A1"
    a2 = container "A2" }
  b = softwareSystem "B" { b1 = container "B1"
    b2 = container "B2" }`;

describe("acyclic and nested elements", () => {
  it("finds a cycle between systems", () => {
    expect(run("acyclic", `${TWO_SYSTEMS} a -> b\nb -> a`)[0]).toMatchObject({
      target: "a",
      targetKind: "boundary",
      message: "participates in a dependency cycle: a → b → a",
    });
  });

  it("does not repeat one level up what the lower level answers", () => {
    const written = `a -> b\nb -> a\n`;
    expect(
      run("acyclic", `${TWO_SYSTEMS} ${written} a1 -> b1\nb2 -> a2`),
    ).toEqual([]);
    const found = run(
      "acyclic",
      `${TWO_SYSTEMS} ${written} a1 -> b1\nb1 -> a1`,
    );
    expect(found.map((v) => v.target)).toEqual(["a1"]);
  });

  it("reads includeAsync for them as well", () => {
    const dsl = `${TWO_SYSTEMS} a -> b "" "" "async"\nb -> a`;
    expect(run("acyclic", dsl)).toEqual([]);
    expect(run("acyclic", dsl, { includeAsync: true })).toHaveLength(1);
  });
});

describe("cohesion and analyze count each dependency once", () => {
  const coupling = (dsl: string) =>
    analyzeArchitecture(load(dsl)).report.boundaries.map((b) => [
      b.name,
      b.cohesion,
      b.coupling,
    ]);

  it("counts a relation of the system itself", () => {
    expect(coupling(`${TWO_SYSTEMS} a -> b`)).toEqual([
      ["a", 0, 1],
      ["b", 0, 0],
    ]);
    const found = run("cohesion", `${TWO_SYSTEMS} a -> b`);
    expect(found.map((v) => v.target)).toEqual(["a"]);
  });

  it("does not add it to the one that details it", () => {
    const both = `${TWO_SYSTEMS} a -> b\na1 -> b1`;
    expect(coupling(both)).toEqual([
      ["a", 0, 1],
      ["b", 0, 0],
    ]);
    const { report } = analyzeArchitecture(load(both));
    expect(report.relationsByStyle.unspecified).toBe(1);
    expect(report.fanIn).toEqual([{ name: "b1", count: 1 }]);
  });

  it("counts a database reached by a container with components", () => {
    const { report } = analyzeArchitecture(load(`${DETAILED} api -> db`));
    expect(report.databases).toEqual({ count: 1, consumes: 1 });
    expect(report.boundaries.find((b) => b.name === "shop")).toMatchObject({
      cohesion: 1,
      coupling: 0,
    });
  });

  it("finds a cycle between systems", () => {
    const { cycles } = analyzeArchitecture(
      load(`${TWO_SYSTEMS} a -> b\nb -> a`),
    ).report;
    expect(cycles).toEqual({ count: 1, smallest: ["a", "b"] });
  });

  it("ignores an external system described with its containers", () => {
    const dsl = `
      ext = softwareSystem "Ext" {
        tags "External"
        e1 = container "E"
      }
      a = softwareSystem "A" { a1 = container "A1" }
      a -> ext`;
    expect(run("cohesion", dsl)).toEqual([]);
  });
});

describe("--fix next to a container with components", () => {
  const fix = (rule: string, dsl: string) => {
    const model = load(dsl);
    const definition = ruleRegistry.find((r) => r.name === rule)!;
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const results = definition.fix!({
      model,
      violations: definition.check(model),
      syntax: structurizrDslSyntax,
      options: undefined,
    });
    const warnings = warn.mock.calls.map((c) => String(c[0]));
    warn.mockRestore();
    return { edits: results.flatMap((r) => r.edits), warnings };
  };

  it.each(["crud", "acl"])("%s only reports it", (rule) => {
    const { edits } = fix(rule, `${DETAILED} api -> db\napi -> stripe`);
    expect(edits).toEqual([]);
  });

  it("dbPerService leaves the decision to a person", () => {
    const { edits, warnings } = fix(
      "dbPerService",
      `${DETAILED} jobs = softwareSystem "Jobs"
       api -> db\nweb -> db\njobs -> db`,
    );
    expect(edits).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining('"api" reaches db without naming the component'),
    ]);
  });

  it("crud does not add a second repo next to one with components", () => {
    const { edits, warnings } = fix(
      "crud",
      `shop = softwareSystem "Shop" {
         web = container "Web"
         ordersRepo = container "Repo" { q = component "Queries" }
         db = container "DB" "" "PostgreSQL"
       }
       ordersRepo -> db
       web -> db`,
    );
    expect(edits).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining('"ordersRepo" already fronts "db"'),
    ]);
  });
});
