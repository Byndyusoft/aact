import { fc, test } from "@fast-check/vitest";
import consola from "consola";

import { analyzeArchitecture } from "../../src/analyze";
import { parseSource } from "../../src/formats/structurizr/parser";
import { structurizrDslSyntax } from "../../src/formats/structurizr/syntax";
import type { Model } from "../../src/model";
import { endOf } from "../../src/model";
import { ruleRegistry } from "../../src/rules/registry";
import type { Violation } from "../../src/rules/types";
import { loadPumlString } from "../helpers/loadPumlString";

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
  c = softwareSystem "C"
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

describe("cohesion judges only what is detailed", () => {
  const targets = (dsl: string) => run("cohesion", dsl).map((v) => v.target);

  it("says nothing about a container described by one component", () => {
    const relations = `web -> api\napi -> db`;
    expect(targets(LEAF + relations)).toEqual([]);
    expect(targets(DETAILED + relations)).toEqual([]);
  });

  it("still measures the system around it", () => {
    const relations = `api -> crm\nweb -> crm`;
    const crm = `crm = softwareSystem "CRM"\n`;
    expect(targets(LEAF + crm + relations)).toEqual(["shop"]);
    expect(targets(DETAILED + crm + relations)).toEqual(["shop"]);
  });

  it("does not count an external system as coupling", () => {
    const vendor = `
      vendor = softwareSystem "Vendor" {
        tags "External"
        gate = container "Gate"
      }\n`;
    expect(targets(`${LEAF}${vendor}api -> vendor\nweb -> vendor`)).toEqual([]);
  });

  it("compares a parent once one component of a child is named", () => {
    const dsl = `
      x = softwareSystem "X"
      shop = softwareSystem "Shop" {
        api = container "API" { c1 = component "1"\nc2 = component "2" }
        web = container "Web"
        db = container "DB"
      }
      web -> db\n`;
    expect(targets(dsl)).toEqual([]);
    expect(targets(`${dsl}x -> c1`)).toEqual(["shop"]);
  });

  it("measures the container once its component is named", () => {
    expect(targets(`${DETAILED} ctl -> db`)).toContain("api");
  });
});

describe("stableDependencies and commonReuse", () => {
  const LIB = (part: string) => `
    lib = softwareSystem "Lib" ${part}
    feature = softwareSystem "Feature"
    a = softwareSystem "A"
    b = softwareSystem "B"
    x = softwareSystem "X"
    y = softwareSystem "Y"
    a -> lib\nb -> lib\nlib -> feature\nfeature -> x\nfeature -> y`;

  it("keep a stable system in the graph after it gets containers", () => {
    const [before] = run("stableDependencies", LIB(""));
    const [after] = run(
      "stableDependencies",
      LIB('{ core = container "Core" }'),
    );
    expect(before).toMatchObject({ target: "lib", targetKind: "element" });
    expect(after).toMatchObject({ target: "lib", targetKind: "boundary" });
    expect(after.message).toBe(before.message);
  });

  it("count a dependency that a nested element details", () => {
    const dsl = (detail: string) => `
      training = softwareSystem "Training" { ui = container "UI" }
      catalog = softwareSystem "Catalog" { repo = container "Models" }
      storage = softwareSystem "Storage"
      catalog -> training\ntraining -> catalog
      storage -> training\ntraining -> storage
      storage -> catalog\ncatalog -> storage
      ${detail}`;
    const about = (detail: string) =>
      run("stableDependencies", dsl(detail)).filter(
        (v) => v.target === "training",
      );
    expect(about("")).toEqual([]);
    expect(about("ui -> repo")).toEqual([]);
  });

  it("do not count an external system described with its containers", () => {
    const vendor = `
      vendor = softwareSystem "Vendor" {
        tags "External"
        gate = container "Gate"
      }`;
    // Counted, four more dependencies would make `lib` less stable than
    // `feature`, and the violation would be gone.
    const [found, ...rest] = run(
      "stableDependencies",
      `${LIB('{ core = container "Core" }')}${vendor}
      a -> vendor\nlib -> vendor "1"\nlib -> vendor "2"
      lib -> vendor "3"\nlib -> vendor "4"`,
    );
    expect(rest).toEqual([]);
    expect(found.message).toContain("(I=0.33)");
  });

  it("accept a dependency between equally stable systems", () => {
    expect(
      run(
        "stableDependencies",
        `a = softwareSystem "A" { p = container "P" }
        b = softwareSystem "B" { q = container "Q" }
        a -> b\nb -> a`,
      ),
    ).toEqual([]);
  });

  it("points at a less stable system that has containers", () => {
    const dsl = LIB("").replace(
      'softwareSystem "Feature"',
      'softwareSystem "Feature" { f = container "F" }',
    );
    const [found] = run("stableDependencies", dsl);
    expect(found.message).toContain('less stable "feature"');
    expect(found.relatedLocations).toHaveLength(1);
  });

  it("does not ask a container to use itself", () => {
    const dsl = `
      shop = softwareSystem "Shop" {
        api = container "API" { ctl = component "Controller" }
        db = container "DB"
      }
      crm = softwareSystem "CRM"
      ctl -> db
      crm -> api
      crm -> db`;
    expect(run("commonReuse", dsl)).toEqual([]);
  });

  it("counts a container with components as a public service", () => {
    const dsl = (part: string) => `
      shop = softwareSystem "Shop" {
        web = container "Web" ${part}
        api = container "API"
      }
      one = softwareSystem "One"
      two = softwareSystem "Two"
      one -> web\none -> api\ntwo -> api`;
    const before = run("commonReuse", dsl(""));
    const after = run("commonReuse", dsl('{ page = component "Page" }'));
    expect(before.map((v) => v.message)).toEqual([
      expect.stringContaining('uses api of "shop" but not web'),
    ]);
    expect(after.map((v) => v.message)).toEqual(before.map((v) => v.message));
  });
});

describe("an element and a boundary of the same name", () => {
  it("keeps the relations with the element", async () => {
    const { model } = await loadPumlString(`@startuml
System(shop, "Shop")
System_Boundary(shop, "Shop") {
  Container(web, "Web")
  Container(api, "API")
}
Container(x, "X")
Container(y, "Y")
Rel(shop, x, "1")
Rel(shop, y, "1")
Rel(web, api, "1")
@enduml`);
    const cohesion = ruleRegistry.find((r) => r.name === "cohesion")!;
    expect([...cohesion.check(model)]).toEqual([]);
    expect(analyzeArchitecture(model).report.boundaries[0]).toMatchObject({
      cohesion: 1,
      coupling: 0,
    });
    expect(endOf(model, { to: "shop", tags: [] })).toBe(model.elements.shop);
  });
});

describe("cycles across levels", () => {
  const cycles = (relations: string) => {
    const dsl = `${TWO_SYSTEMS} ${relations}`;
    const found = run("acyclic", dsl).map((v) => v.message);
    // `analyze` counts what `acyclic` reports.
    expect(analyzeArchitecture(load(dsl)).report.cycles.count).toBe(
      found.length,
    );
    return found;
  };

  it("keeps a cycle between systems that is not one between containers", () => {
    expect(cycles("a -> b\nb -> a\na1 -> b1\nb2 -> a2")).toEqual([
      "participates in a dependency cycle: a → b → a",
    ]);
  });

  it("finds one written on the system one way and on a container back", () => {
    expect(cycles("a -> b\nb -> a1")).toEqual([
      "participates in a dependency cycle: a → b → a",
    ]);
    expect(cycles("a1 -> b\nb2 -> a1")).toEqual([
      "participates in a dependency cycle: a1 → b → a1",
    ]);
    expect(cycles("a -> b\nb1 -> b2\nb2 -> c\nc -> a2")).toEqual([
      "participates in a dependency cycle: a → b → c → a",
    ]);
  });

  it("does not take relations inside a system for a way through it", () => {
    expect(cycles("a -> b\na1 -> a2\na2 -> a1")).toEqual([
      "participates in a dependency cycle: a1 → a2 → a1",
    ]);
    expect(cycles("a -> b\nb1 -> b2")).toEqual([]);
  });

  it("reports a tangle once", () => {
    expect(cycles("a -> b\nb -> a1\na -> c\nc -> a2")).toHaveLength(1);
    expect(cycles("a1 -> c\nc -> a1\na -> c\nc -> a2")).toHaveLength(1);
  });

  it("does not repeat a cycle that a longer way passes through", () => {
    const relations = "a -> b\nb -> c\nc -> d\nd -> c\nc -> a1";
    expect(cycles(`d = softwareSystem "D"\n${relations}`)).toEqual([
      "participates in a dependency cycle: c → d → c",
    ]);
  });

  it("reports separate cycles separately", () => {
    const more = `
      d = softwareSystem "D" { d1 = container "D1" }
      e = softwareSystem "E"\n`;
    expect(cycles(`${more}a -> b\nb -> a1\nd -> e\ne -> d1`)).toHaveLength(2);
  });

  it("finds one between two containers written from their insides", () => {
    expect(cycles("a1 -> b\nb1 -> a")).toEqual([
      "participates in a dependency cycle: a1 → b → a1",
    ]);
    expect(cycles("a -> b\nb1 -> c\nc -> a")).toEqual([
      "participates in a dependency cycle: c → a → b → c",
    ]);
    expect(cycles("a1 -> c\nc -> b\nb1 -> a")).toHaveLength(1);
  });

  it("follows what the parent of the element it arrives at does", () => {
    expect(cycles("a -> b1\nb -> c\nc -> a")).toHaveLength(1);
  });

  it("does not take a system both ends are in for a way back", () => {
    expect(
      run(
        "acyclic",
        `shop = softwareSystem "Shop" {
          api = container "API" { ctl = component "C" }
          web = container "Web"
          bus = container "Bus"
        }
        crm = softwareSystem "CRM"
        api -> web\nctl -> bus`,
      ),
    ).toEqual([]);
  });

  it("believes the detail, sync or async", () => {
    const parents = "a -> b\nb -> a2\n";
    expect(cycles(parents)).toHaveLength(1);
    // Only `a1` uses `b`, and `b` uses `a2`: no cycle.
    expect(cycles(`${parents}a1 -> b`)).toEqual([]);
    expect(cycles(`${parents}a1 -> b "" "" "async"`)).toEqual([]);
  });

  it("does not guess when nobody drew the systems as dependent", () => {
    expect(cycles("a1 -> b1\nb2 -> a2")).toEqual([]);
    expect(cycles("c -> a\na1 -> b1\nb2 -> a2")).toEqual([]);
  });
});

describe("a component has the role of its container", () => {
  const GATE = (relations: string) => `
    crm = softwareSystem "CRM" { tags "External" }
    shop = softwareSystem "Shop" {
      web = container "Web"
      crmAcl = container "CRM ACL" { tags "acl"
        client = component "Client" }
    }
    ${relations}`;
  const REPO = (relations: string) => `
    shop = softwareSystem "Shop" {
      web = container "Web"
      ordersRepo = container "Repo" { tags "repo"
        mapper = component "Mapper"
        cache = component "Cache" }
      db = container "DB" "" "PostgreSQL"
    }
    ${relations}`;

  it("acl and apiGateway", () => {
    const dsl = GATE(`client -> crm "Calls" "HTTPS"`);
    expect(run("acl", dsl)).toEqual([]);
    expect(run("apiGateway", dsl).map((v) => v.target)).toEqual(["client"]);
  });

  it("crud", () => {
    expect(run("crud", REPO("mapper -> db\nmapper -> cache"))).toEqual([]);
    const [found] = run("crud", REPO("mapper -> web"));
    expect(found.message).toContain("non-database dependencies: web");
  });

  it("dbPerService counts the container as one owner", () => {
    const own = "mapper -> db\ncache -> db";
    expect(run("dbPerService", REPO(own))).toEqual([]);
    expect(run("dbPerService", REPO(`${own}\nweb -> db`))).toHaveLength(1);
  });

  it("containers grouped by a container boundary stay separate", async () => {
    const { model } = await loadPumlString(`@startuml
Container_Boundary(orders_repo, "Orders") {
  Container(api, "API")
}
ContainerDb(db, "DB")
Rel(api, db, "SQL")
@enduml`);
    const crud = ruleRegistry.find((r) => r.name === "crud")!;
    expect([...crud.check(model)].map((v) => v.target)).toEqual(["api"]);
  });
});

// What `check` says must not depend on how far a container is described.
describe("describing a container — any model", () => {
  const NAMES = [
    "web",
    "api",
    "ordersRepo",
    "crmAdapter",
    "db",
    "crm",
    "stripe",
    "user",
  ];
  const DESCRIBED = ["web", "api", "ordersRepo", "crmAdapter", "crm"];
  const model = (detailed: string | undefined, relations: string[]) => {
    const inside = (id: string) => {
      if (detailed !== id) return "";
      return id === "crm"
        ? '{ part = container "Part" }'
        : '{ part = component "Part" }';
    };
    const container = (id: string) => `${id} = container "${id}" ${inside(id)}`;
    return load(`
      user = person "User"
      stripe = softwareSystem "Stripe" { tags "External" }
      crm = softwareSystem "CRM" ${inside("crm")}
      shop = softwareSystem "Shop" {
        ${container("web")}
        ${container("api")}
        ${container("ordersRepo")}
        ${container("crmAdapter")}
        db = container "db" "" "PostgreSQL"
      }
      ${relations.join("\n")}`);
  };
  const pairs = fc.uniqueArray(
    fc.tuple(
      fc.constantFrom(...NAMES),
      fc.constantFrom(...NAMES),
      fc.boolean(),
    ),
    { maxLength: 9, selector: ([from, to]) => `${from} ${to}` },
  );
  const drawn = (relations: [string, string, boolean][]) =>
    relations.filter(([from, to]) => from !== to && from !== "stripe");
  /** Violations by target, the nested element counted as its container. */
  const targets = (
    rule: (typeof ruleRegistry)[number],
    m: Model,
    detailed?: string,
  ): unknown => {
    const found = [...rule.check(m)].map((v) =>
      v.target === "part" ? detailed : v.target,
    );
    // A cycle may be named after another of its members.
    if (rule.name === "acyclic") return found.length > 0;
    return [...new Set(found)].toSorted();
  };

  test.prop([pairs, fc.constantFrom(...DESCRIBED)])(
    "a component nobody mentions changes nothing",
    (relations, detailed) => {
      const lines = drawn(relations).map(([from, to]) => `${from} -> ${to}`);
      for (const rule of ruleRegistry) {
        expect([rule.name, targets(rule, model(detailed, lines))]).toEqual([
          rule.name,
          targets(rule, model(undefined, lines)),
        ]);
      }
    },
  );

  // cohesion, stableDependencies and commonReuse measure the elements
  // themselves, so for them a named component is new information.
  const ROLE_RULES = ruleRegistry.filter((r) =>
    ["crud", "acl", "apiGateway", "dbPerService", "acyclic"].includes(r.name),
  );
  test.prop([pairs, fc.constantFrom(...DESCRIBED.slice(0, 4))])(
    "nor does moving relations to the component",
    (relations, detailed) => {
      const lines = drawn(relations).map(([from, to]) => `${from} -> ${to}`);
      const moved = drawn(relations).map(([from, to, move]) =>
        [from, to]
          .map((end) => (move && end === detailed ? "part" : end))
          .join(" -> "),
      );
      for (const rule of ROLE_RULES) {
        expect([
          rule.name,
          targets(rule, model(detailed, moved), detailed),
        ]).toEqual([rule.name, targets(rule, model(undefined, lines))]);
      }
    },
  );

  // Every container described at once; a relation may start at either of
  // two components, but still ends at the container as a whole.
  test.prop([pairs, fc.array(fc.boolean(), { minLength: 9, maxLength: 9 })])(
    "nor does saying who calls, in every container",
    (relations, second) => {
      const CONTAINERS = ["web", "api", "ordersRepo", "crmAdapter"];
      const parts = (id: string) =>
        `${id} = container "${id}" {
          ${id}_1 = component "One"
          ${id}_2 = component "Two"
        }`;
      const all = (lines: string[]) =>
        load(`
          user = person "User"
          stripe = softwareSystem "Stripe" { tags "External" }
          crm = softwareSystem "CRM"
          shop = softwareSystem "Shop" {
            ${CONTAINERS.map((id) => parts(id)).join("\n")}
            db = container "db" "" "PostgreSQL"
          }
          ${lines.join("\n")}`);
      const lines = drawn(relations).map(([from, to]) => `${from} -> ${to}`);
      const moved = drawn(relations).map(([from, to, move], i) => {
        const part = second[i] ? "_2" : "_1";
        const isMoved = move && CONTAINERS.includes(from);
        return `${from}${isMoved ? part : ""} -> ${to}`;
      });
      for (const rule of ROLE_RULES) {
        const names = targets(rule, all(moved));
        expect([
          rule.name,
          Array.isArray(names)
            ? [...new Set(names.map((n) => String(n).replace(/_[12]$/, "")))]
            : names,
        ]).toEqual([rule.name, targets(rule, model(undefined, lines))]);
      }
    },
  );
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

  it("crud leaves the components of a repo or relay with their database", () => {
    const { edits } = fix(
      "crud",
      `shop = softwareSystem "Shop" {
         relay = container "Outbox" "" "" "relay" {
           poller = component "Poller"
         }
         db = container "DB" "" "PostgreSQL"
         billing = container "Billing"
       }
       poller -> db
       poller -> billing`,
    );
    expect(edits).toEqual([]);
  });

  it("dbPerService knows a repo drawn with its components as the owner", () => {
    const { edits, warnings } = fix(
      "dbPerService",
      `shop = softwareSystem "Shop" {
         ordersRepo = container "Repo" { sql = component "SQL" }
         db = container "DB" "" "PostgreSQL"
         billing = container "Billing"
         web = container "Web" { ctl = component "C" }
       }
       sql -> db
       billing -> db
       ctl -> db`,
    );
    expect(edits).toEqual([]);
    expect(warnings).toEqual([
      expect.stringContaining('"ordersRepo" owns db and has components inside'),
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
