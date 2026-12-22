import { analyzeArchitecture } from "../../src/analyze";
import { generate } from "../../src/formats/structurizr/generate";
import { parseSource } from "../../src/formats/structurizr/parser";
import type { Model } from "../../src/model";
import { ruleRegistry } from "../../src/rules/registry";
import { loadPumlString } from "../helpers/loadPumlString";
import { makeModel } from "../helpers/makeModel";

const load = (dsl: string): Model => {
  const { model, parseErrors } = parseSource(
    `workspace {\nmodel {\n${dsl}\n}\n}`,
    "w.dsl",
  );
  expect(parseErrors).toEqual([]);
  return model;
};

const targets = (rule: string, dsl: string): string[] =>
  ruleRegistry
    .find((r) => r.name === rule)!
    .check(load(dsl))
    .map((v) => v.target);

describe("a role inside a system", () => {
  it.each(["", '{ part = component "Part" }'])(
    "is seen however the container is drawn %s",
    (part) => {
      const dsl = `
crm = softwareSystem "CRM" { tags "External" }
shop = softwareSystem "Shop" {
  crm_acl = container "CRM ACL" "" "" "acl" ${part}
  orders_repo = container "Orders repo" ${part.replace("part", "dao")}
}
ledger = softwareSystem "Ledger" { ldb = container "Ledger DB" "" "PostgreSQL" }
shop -> crm
shop -> ldb`;
      expect(targets("acl", dsl)).toEqual([]);
      expect(targets("crud", dsl)).toEqual([]);
    },
  );
});

describe("crud — what a repo may call", () => {
  it.each([
    ["api", ["orders_repo"]],
    ["data_repo", []],
  ])("its neighbours only inside a repo: %s", (container, expected) => {
    expect(
      targets(
        "crud",
        `s = softwareSystem "S" {
  ${container} = container "Container" {
    ctl = component "Controller"
    orders_repo = component "Orders repo"
    orders_repo -> ctl "notifies"
  }
}`,
      ),
    ).toEqual(expected);
  });

  it.each([
    ["warmer", "Cache warmer", ["repo"]],
    ["queue_admin", "Queue admin", ["repo"]],
    ["events", "Events queue", ["repo"]],
    ["ordersDb", "Orders", []],
    ["orders", "Orders database", []],
    ["cache", "Redis", []],
  ])("a container named %s / %s", (id, label, expected) => {
    for (const parts of ["", '{ c = component "C" }']) {
      expect(
        targets(
          "crud",
          `s = softwareSystem "S" {
  repo = container "Repo" "" "" "repo"
  ${id} = container "${label}" ${parts}
  repo -> ${id}
}`,
        ),
      ).toEqual(expected);
    }
  });

  it("lets a relay publish to a queue drawn with topics", () => {
    expect(
      targets(
        "crud",
        `s = softwareSystem "S" {
  relay = container "Relay" "" "" "relay"
  events = container "Events queue" { t = component "Topic" }
  relay -> events
}`,
      ),
    ).toEqual([]);
  });
});

describe("a database drawn with its tables", () => {
  const SHOP = (tables: string, to = "orders_db") => `
  shop = softwareSystem "Shop" {
    orders = container "Orders"
    billing = container "Billing"
    orders_repo = container "Repo" "" "" "repo"
    orders_db = container "Orders" "" "PostgreSQL" ${tables}
  }
  orders -> ${to}
  billing -> ${to}
  orders_repo -> ${to}`;
  const TABLES = `{ t = component "Orders table"
    l = component "Lines table"
    l -> t }`;

  it.each(["crud", "dbPerService"])("is a database for %s", (rule) => {
    const plain = targets(rule, SHOP(""));
    expect(plain.length).toBeGreaterThan(0);
    expect(targets(rule, SHOP(TABLES))).toEqual(plain);
    expect(targets(rule, SHOP(TABLES, "t"))).toEqual(plain);
  });

  it("belongs to somebody else in an external system", () => {
    const dsl = SHOP(TABLES).replace(
      'softwareSystem "Shop" {',
      'softwareSystem "Shop" {\ntags "External"',
    );
    expect(targets("crud", dsl)).toEqual([]);
  });

  it("counts once in analyze, whatever is inside", () => {
    const count = (dsl: string) =>
      analyzeArchitecture(load(dsl)).report.databases;
    expect(count(SHOP(TABLES))).toEqual(count(SHOP("")));
    expect(count(SHOP(TABLES, "t"))).toEqual(count(SHOP("")));
  });

  it("is recognised when opened with !element, and in PlantUML", async () => {
    const opened = load(`${SHOP("")}
!element orders_db {
  t = component "Orders table"
}`);
    const { model: puml } = await loadPumlString(`@startuml
Container_Boundary(orders_db, "Orders DB") {
  Component(t, "Orders table")
}
@enduml`);
    expect(opened.boundaries.orders_db).toMatchObject({
      role: "database",
      technology: "PostgreSQL",
    });
    expect(puml.boundaries.orders_db.role).toBe("database");
  });

  it("is written back by generate", () => {
    const model = load(SHOP(TABLES));
    const [file] = generate(model).files;
    const again = parseSource(file.content, "w.dsl").model;
    expect(
      again.boundaries["shop.orders_db"] ?? again.boundaries.orders_db,
    ).toMatchObject({ role: "database", technology: "PostgreSQL" });
  });
});

describe("cohesion", () => {
  it.each(["", '{ part = component "Part" }'])(
    "a component nobody mentions changes nothing %s",
    (part) => {
      expect(
        targets(
          "cohesion",
          `shop = softwareSystem "Shop" {
  api = container "API" { ctl = component "Controller" }
  web = container "Web" ${part}
  bff = container "BFF" ${part.replace("part", "other")}
  web -> ctl
  bff -> ctl
}`,
        ),
      ).toContain("shop");
    },
  );
});

describe("cycles", () => {
  it("are counted the same whatever the names", () => {
    const count = (pay: string, orders: string, mail: string): number =>
      targets(
        "acyclic",
        `crm = softwareSystem "CRM"
shop = softwareSystem "Shop" {
  ${[pay, orders, mail].map((n) => `${n} = container "${n}"`).join("\n")}
}
${pay} -> ${orders}
${orders} -> ${pay}
${pay} -> crm
${mail} -> crm
crm -> shop`,
      ).length;
    expect(count("a", "b", "c")).toBe(count("b", "c", "a"));
  });

  it("tells the shortest one of a tangle", () => {
    const model = load(`p9 = person "P"
s1 = softwareSystem "S1" { c4 = container "C4" }
s5 = softwareSystem "S5"
c4 -> p9
p9 -> s1
s1 -> s5
s5 -> c4`);
    expect(analyzeArchitecture(model).report.cycles.smallest).toHaveLength(2);
  });

  it("does not search every system for every other", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `s${i}`);
    const model = load(
      [
        ...names.map(
          (n) => `${n} = softwareSystem "${n}" { c${n} = container "C" }`,
        ),
        ...names.map((n, i) => `${n} -> ${names[(i + 1) % names.length]}`),
      ].join("\n"),
    );
    const started = performance.now();
    for (const rule of ruleRegistry) rule.check(model);
    analyzeArchitecture(model);
    expect(performance.now() - started).toBeLessThan(5000);
  }, 30_000);

  const ring = (size: number, chords: [number, number][] = []): Model => {
    const next = (i: number): string => `e${(i + 1) % size}`;
    return makeModel({
      elements: Array.from({ length: size }, (_, i) => ({
        name: `e${i}`,
        relations: [
          { to: next(i) },
          ...chords.filter(([a]) => a === i).map(([, b]) => ({ to: `e${b}` })),
        ],
      })),
    });
  };

  it("analyze finds the shortest one without a search from every member", () => {
    const started = performance.now();
    expect(analyzeArchitecture(ring(8000)).report.cycles.smallest).toHaveLength(
      8000,
    );
    expect(performance.now() - started).toBeLessThan(3000);
    expect(
      analyzeArchitecture(
        ring(50, [
          [20, 10],
          [40, 37],
        ]),
      ).report.cycles.smallest,
    ).toEqual(["e37", "e38", "e39", "e40"]);
  });
});

it("analyze reads the async tag in any case", () => {
  const model = load(`a = softwareSystem "A"
b = softwareSystem "B"
a -> b "x" "y" "Async"`);
  expect(JSON.stringify(analyzeArchitecture(model).report)).toContain(
    '"async":1',
  );
});
