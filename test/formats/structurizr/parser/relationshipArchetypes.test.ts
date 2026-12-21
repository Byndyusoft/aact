import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (archetypes: string, body: string, header = "") => {
  const result = parseSource(
    `workspace {
      ${header}
      model {
        ${archetypes && `archetypes {\n${archetypes}\n}`}
        ${body}
      }
    }`,
    "test.dsl",
  );
  expect(result.parseErrors).toEqual([]);
  expect(result.issues).toEqual([]);
  return result.model.elements;
};

const AB = `a = softwareSystem "A"
b = softwareSystem "B"`;

describe("Structurizr parser — relationship archetypes", () => {
  it("applies technology, description, tags and properties", () => {
    const { a } = parse(
      `https = -> {
        technology "HTTPS"
        description "calls"
        tag "HTTPS"
        properties {
          "tls" "1.3"
        }
      }`,
      `${AB}\na --https-> b`,
    );
    expect(a.relations).toMatchObject([
      {
        to: "b",
        technology: "HTTPS",
        description: "calls",
        tags: ["HTTPS"],
        properties: { tls: "1.3" },
      },
    ]);
  });

  it("explicit values win", () => {
    const { a } = parse(
      `https = -> {
        technology "HTTPS"
        description "calls"
      }`,
      `${AB}\na --HTTPS-> b "pays" "gRPC" "x"`,
    );
    expect(a.relations).toMatchObject([
      { description: "pays", technology: "gRPC", tags: ["x"] },
    ]);
  });

  // Mirrors `DslTests.test_archetypesForExtension`.
  it("extends another archetype and the defaults of `->`", () => {
    const { a, b } = parse(
      `softwaresystem {
        tag "Default"
      }
      ext = softwareSystem {
        tag "Partner"
      }
      -> {
        technology "TCP"
        tag "Default"
      }
      sync = -> {
        tag "Sync"
      }
      https = --sync-> {
        technology "HTTPS"
        tag "HTTPS"
      }`,
      `a = softwareSystem "A"
      b = ext "B"
      a --https-> b "calls"
      b -> a "plain"`,
    );
    expect(a.relations).toMatchObject([
      { technology: "HTTPS", tags: ["Default", "Sync", "HTTPS"] },
    ]);
    expect(b.tags).toEqual(["Default", "Partner"]);
    expect(b.relations).toMatchObject([
      { technology: "TCP", tags: ["Default"] },
    ]);
  });

  it("works with an implicit source and `this`", () => {
    const { b, a } = parse(
      `https = -> {
        technology "HTTPS"
      }`,
      `a = softwareSystem "A"
      b = softwareSystem "B" {
        --https-> a "one"
        a --https-> this "two"
      }`,
    );
    expect(b.relations).toMatchObject([{ to: "a", technology: "HTTPS" }]);
    expect(a.relations).toMatchObject([{ to: "b", technology: "HTTPS" }]);
  });

  it("an undeclared archetype is a plain relationship", () => {
    const { a } = parse("", `${AB}\na --nope-> b "x"`);
    expect(a.relations).toMatchObject([{ to: "b", description: "x" }]);
    expect(a.relations[0].technology).toBeUndefined();
  });
});

describe("Structurizr parser — hierarchical identifiers", () => {
  it("resolves a name against every enclosing element", () => {
    const elements = parse(
      "",
      `s = softwareSystem "S" {
        db = container "DB"
        api = container "API" {
          c1 = component "C1"
          c2 = component "C2" {
            -> c1 "sibling"
            -> db "up two levels"
          }
        }
        api.c1 -> db "relative path"
      }
      s.api.c1 -> s.api.c2 "full path"`,
      "!identifiers hierarchical",
    );
    const targets = (name: string) => elements[name].relations.map((r) => r.to);
    expect(targets("s.api.c2")).toEqual(["s.api.c1", "s.db"]);
    expect(targets("s.api.c1")).toEqual(["s.db", "s.api.c2"]);
  });
});
