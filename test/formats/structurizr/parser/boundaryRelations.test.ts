import { parseSource } from "../../../../src/formats/structurizr/parser";

// A softwareSystem with containers (or a container with components)
// becomes a Boundary. Relationships written on it stay in the model:
// they are how Structurizr says "something inside takes part".

const parse = (model: string) =>
  parseSource(`workspace {\n  model {\n${model}\n  }\n}`, "w.dsl");

const targets = (
  node: { relations?: readonly { to: string }[] } | undefined,
): string[] | undefined => node?.relations?.map((r) => r.to);

const SRC = `
    u = person "User"
    ss = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Ctl"
      }
      db = container "DB"
    }
    u -> ss "uses"
    u -> api "calls"
    ss -> u "notifies" "SMTP" "async"
    api -> db "reads"
    db -> api "callback"
    u -> db "inspects"`;

describe("Structurizr DSL — relationships at a boundary endpoint", () => {
  const { model, issues, parseErrors } = parse(SRC);

  it("keeps them on either side", () => {
    expect(parseErrors).toEqual([]);
    expect(targets(model.elements.u)).toEqual(["ss", "api", "db"]);
    expect(targets(model.elements.db)).toEqual(["api"]);
    expect(targets(model.boundaries.api)).toEqual(["db"]);
    expect(model.boundaries.ss.relations).toEqual([
      expect.objectContaining({
        to: "u",
        description: "notifies",
        technology: "SMTP",
        tags: ["async"],
        sourceLocation: expect.objectContaining({ file: "w.dsl" }),
      }),
    ]);
  });

  it("hints at those that do not say which nested element takes part", () => {
    // `u -> ss` is detailed by `u -> api` and `u -> db`.
    expect(issues).toEqual([
      {
        kind: "relations-not-detailed",
        boundary: "api",
        relations: [
          { from: "db", to: "api" },
          { from: "u", to: "api" },
          { from: "api", to: "db" },
        ],
      },
      {
        kind: "relations-not-detailed",
        boundary: "ss",
        relations: [{ from: "ss", to: "u" }],
      },
    ]);
  });

  it("names an undeclared source as undeclared", () => {
    const result = parse(`b = softwareSystem "B"\nghost -> b`);
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "relationship-source-not-represented",
        message: expect.stringContaining(
          'no element "ghost" is declared before it',
        ),
      }),
    ]);
  });

  it("does not add the relationships Structurizr implies", () => {
    const result = parse(`
    !impliedRelationships true
    u = person "U"
    other = softwareSystem "O"
    ss = softwareSystem "S" {
      api = container "A"
    }
    u -> api "x"
    api -> other "y"`);
    expect(targets(result.model.elements.u)).toEqual(["api"]);
    expect(targets(result.model.elements.api)).toEqual(["other"]);
    expect(result.model.boundaries.ss).not.toHaveProperty("relations");
    expect(result.issues).toEqual([]);
  });

  it("drops a relationship between a parent and its own part", () => {
    const result = parse(`
    ss = softwareSystem "S" {
      api = container "A" {
        ctl = component "C"
      }
    }
    ss -> ctl "x"
    ctl -> api "y"`);
    expect(result.model.boundaries.ss).not.toHaveProperty("relations");
    expect(result.model.elements.ctl.relations).toEqual([]);
    expect(result.issues).toEqual([
      { kind: "relation-to-own-part", from: "ctl", to: "api" },
      { kind: "relation-to-own-part", from: "ss", to: "ctl" },
    ]);
  });

  it("reads one written inside a nested element", () => {
    const result = parse(`
    u = person "U"
    ss = softwareSystem "S" {
      api = container "A" {
        ss -> u "tells"
      }
    }`);
    expect(targets(result.model.boundaries.ss)).toEqual(["u"]);
    expect(result.model.boundaries.ss.elementNames).toEqual(["api"]);
  });

  it("applies !relationships to them", () => {
    const result = parse(`
    u = person "U"
    ss = softwareSystem "S" {
      api = container "A"
      -> u "tells"
    }
    !relationships "*->*" {
      tag Seen
    }`);
    expect(result.model.boundaries.ss.relations?.[0].tags).toEqual(["Seen"]);
  });
});
