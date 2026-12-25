import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { load } from "../../../src/formats/plantuml/load";

const loadLines = async (...lines: string[]) => {
  const dir = await mkdtemp(path.join(tmpdir(), "aact-puml-loss-"));
  const file = path.join(dir, "main.puml");
  await writeFile(file, ["@startuml", ...lines, "@enduml", ""].join("\n"));
  const { model, issues } = await load(file);
  return {
    model,
    messages: issues.map((i) => ("message" in i ? i.message : i.kind)),
  };
};

const ABC = ['Container(a, "A")', 'Container(b, "B")', 'Container(c, "C")'];

describe("PlantUML — plain arrows between C4 elements", () => {
  it("are counted in one note and add no relations", async () => {
    const { model, messages } = await loadLines(
      ...ABC,
      'Rel(a, b, "uses")',
      "b --> a",
      "b -[#red,dashed]up-> c : note",
      "a <|-- b",
      "a -left-> b",
      'a --> "1" b',
    );
    expect(messages).toEqual([
      expect.stringMatching(/^5 plain arrow\(s\).*`b --> a`/),
    ]);
    expect(model.elements.b.relations).toEqual([]);
  });

  it.each([
    "a ==> b",
    "a ~~> b",
    "a - b",
    "a .> b",
    "a <== b",
    "a <|== b",
    "a o--> b",
    "a x--> b",
    "a =up=> b",
    "a =[#red]=> b",
    "a = b",
    "a . b : x",
    "a ~ b",
    "a )-- b",
    "a )--( b",
    "a 0)--(0 b",
    "a -0)- b",
    "a -(0)- b",
    "a @--> b",
    "a --0 b",
    'a "1" ==> "n" b : x',
    'a "1--2" --> b',
  ])("reports `%s`, not a syntax error", async (arrow) => {
    const { messages } = await loadLines(...ABC, arrow);
    expect(messages).toEqual([expect.stringContaining(`1 plain arrow(s)`)]);
    expect(messages[0]).toContain(arrow);
  });

  it("stay silent for layout arrows and for other shapes", async () => {
    const { messages } = await loadLines(
      ...ABC,
      "a -[hidden]-> b",
      "z ..> a",
      "[x] --> [y]",
      "note right of a : text --> more",
    );
    expect(messages).toEqual([]);
  });
});

describe("PlantUML — includes by URL", () => {
  it("reports a remote file with elements, not the C4 stdlib or icons", async () => {
    const { messages } = await loadLines(
      "!define DEVICONS https://raw.githubusercontent.com/tupadr3/plantuml-icon-font-sprites/master/devicons",
      "!$shared = 'https://example.com/shared'",
      "!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml",
      "!include <C4/C4_Container>",
      "!include DEVICONS/angular.puml",
      "!includeurl https://example.com/one.puml",
      "!include $shared/two.puml",
      ...ABC,
    );
    expect(messages).toEqual([
      expect.stringContaining('"https://example.com/one.puml"'),
      expect.stringContaining('"https://example.com/shared/two.puml"'),
    ]);
  });
});

describe("PlantUML — string concatenation", () => {
  it("evaluates literals and known constants", async () => {
    const { model } = await loadLines(
      '!$p = "shop"',
      '!$api = $p + "_api"',
      'Container($api, "API " + $p)',
      'Container($p + "_db", "DB")',
      'Rel($api, $p + "_db", "reads")',
      'Container(x, "X" + $unknown)',
    );
    expect(Object.keys(model.elements).toSorted()).toEqual([
      "shop_api",
      "shop_db",
      "x",
    ]);
    expect(model.elements.shop_api.label).toBe("API shop");
    expect(model.elements.shop_api.relations).toMatchObject([
      { to: "shop_db" },
    ]);
  });
});

describe("PlantUML — a boundary without an alias", () => {
  it("is left out with a warning, its contents move one level up", async () => {
    const { model, messages } = await loadLines(
      'System_Boundary(shop, "Shop") {',
      'Boundary("", "Group") {',
      'Container(a, "A")',
      'Container_Boundary(api, "API") {',
      'Component(c, "C")',
      "}",
      "}",
      "}",
    );
    expect(model.boundaries.shop).toMatchObject({
      elementNames: ["a"],
      boundaryNames: ["api"],
    });
    expect(model.rootBoundaryNames).toEqual(["shop"]);
    expect(messages).toEqual([
      "Boundary at line 3 has no alias — left out, its contents are kept.",
    ]);
  });

  it("leaves nested boundaries at the root when it is there itself", async () => {
    const { model } = await loadLines(
      'Boundary("", "Group") {',
      'Container_Boundary(api, "API") {',
      'Component(c, "C")',
      "}",
      "}",
    );
    expect(model.rootBoundaryNames).toEqual(["api"]);
  });
});
