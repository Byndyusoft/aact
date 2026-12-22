import { analyzeArchitecture } from "../../src/analyze";
import { parseSource } from "../../src/formats/structurizr/parser";
import type { Model } from "../../src/model";
import { ruleRegistry } from "../../src/rules/registry";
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
  ])("a boundary named %s / %s", (id, label, expected) => {
    expect(
      targets(
        "crud",
        `s = softwareSystem "S" {
  repo = container "Repo" "" "" "repo"
  ${id} = container "${label}" { c = component "C" }
  repo -> ${id}
}`,
      ),
    ).toEqual(expected);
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
