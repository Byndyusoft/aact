import { parseSource } from "../../../../src/formats/structurizr/parser";

// A softwareSystem with containers (or a container with components)
// becomes a Boundary in aact, and a Boundary cannot own or receive a
// Relation. Such relationships are dropped with a warning that says
// what to write instead — never left behind as a dangling relation.

const SRC = `workspace {
  model {
    u = person "User"
    ss = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Ctl"
      }
      db = container "DB"
    }
    u -> ss "uses"
    u -> api "calls"
    ss -> u "notifies"
    api -> db "reads"
    db -> api "callback"
    u -> db "inspects"
  }
}`;

describe("Structurizr DSL — relationships at a boundary endpoint", () => {
  const result = parseSource(SRC, "w.dsl");

  it("keeps relations between elements and drops the rest", () => {
    expect(result.parseErrors).toEqual([]);
    expect(result.model.elements["u"].relations.map((r) => r.to)).toEqual([
      "db",
    ]);
    expect(result.model.elements["db"].relations).toEqual([]);
    expect(result.issues).not.toContainEqual(
      expect.objectContaining({ kind: "dangling-relation" }),
    );
  });

  it("explains each dropped destination", () => {
    const destinations = result.issues.filter(
      (i) =>
        i.kind === "loader-warning" &&
        i.code === "relationship-destination-not-represented",
    );
    expect(
      destinations.map((i) => i.kind === "loader-warning" && i.element),
    ).toEqual(["u", "u", "db"]);
    const toSs = destinations[0];
    expect(toSs.kind === "loader-warning" && toSs.message).toBe(
      'Relationship "u -> ss" was dropped: "ss" contains nested elements, ' +
        "so aact models it as a boundary, and boundaries cannot be the " +
        "destination of a relationship. To keep the dependency in the " +
        'checks, point it at the container or component inside "ss" that ' +
        "receives the call.",
    );
  });

  it("explains each dropped source", () => {
    const sources = result.issues.filter(
      (i) =>
        i.kind === "loader-warning" &&
        i.code === "relationship-source-not-represented",
    );
    expect(sources).toHaveLength(2);
    const messages = sources.map((i) =>
      i.kind === "loader-warning" ? i.message : "",
    );
    expect(messages[0]).toContain('Relationship "ss -> u" was dropped');
    expect(messages[0]).toContain(
      'start it at the container or component inside "ss" that makes the call',
    );
    expect(messages[1]).toContain('Relationship "api -> db" was dropped');
  });

  it("names an undeclared source as undeclared, not as a boundary", () => {
    const { issues } = parseSource(
      `workspace {
  model {
    b = softwareSystem "B"
    ghost -> b
  }
}`,
      "w.dsl",
    );
    const issue = issues.find(
      (i) =>
        i.kind === "loader-warning" &&
        i.code === "relationship-source-not-represented",
    );
    expect(issue?.kind === "loader-warning" && issue.message).toContain(
      'no element "ghost" is declared before it',
    );
  });

  it("drops implied edges to boundaries without warnings", () => {
    const { model, issues } = parseSource(
      `workspace {
  model {
    !impliedRelationships true
    u = person "U"
    other = softwareSystem "O"
    ss = softwareSystem "S" {
      api = container "A"
    }
    u -> api "x"
    api -> other "y"
  }
}`,
      "w.dsl",
    );
    expect(model.elements["u"].relations.map((r) => r.to)).toEqual(["api"]);
    expect(model.elements["api"].relations.map((r) => r.to)).toEqual(["other"]);
    expect(issues).toEqual([]);
  });
});
