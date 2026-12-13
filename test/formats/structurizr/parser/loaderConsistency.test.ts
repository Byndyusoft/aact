import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (body: string, header = "") =>
  parseSource(`workspace {\n${header}\nmodel {\n${body}\n}\n}\n`, "t.dsl");

const codes = (r: ReturnType<typeof parse>): string[] =>
  r.issues.map((i) => (i.kind === "loader-warning" ? i.code : i.kind));

describe("Structurizr DSL loader — consistency with workspace.json", () => {
  it("honours the External tag on every kind and inherits it", () => {
    const { model, issues } = parse(`
p = person "P" "" "External"
e = element "E" {
  tags "External"
}
x = softwareSystem "X" {
  tags "External"
  api = container "API" {
    c = component "C"
  }
}
s = softwareSystem "S" {
  k = container "K" {
    tags "External"
    kc = component "KC"
  }
  plain = container "Plain"
}`);
    expect(issues).toEqual([]);
    for (const name of ["p", "e", "c", "kc"]) {
      expect(model.elements[name].external).toBe(true);
    }
    expect(model.elements.plain.external).toBe(false);
    expect(model.elements.c.tags).toEqual([]);
  });

  it("marks an element external when a reopen adds the tag", () => {
    const { model } = parse(`
s = softwareSystem "S" {
  api = container "API"
}
api {
  tags "External"
}`);
    expect(model.elements.api.external).toBe(true);
  });

  it("infers component kinds like the JSON loader", () => {
    const { model } = parse(`
s = softwareSystem "S" {
  c = container "C" {
    db = component "Store" "" "PostgreSQL"
    q = component "Bus" "" "" "Queue"
    plain = component "Ctl" "" "Spring"
    later = component "Later"
  }
}
later {
  technology "Kafka"
}`);
    expect(model.elements.db.kind).toBe("ComponentDb");
    expect(model.elements.q.kind).toBe("ComponentQueue");
    expect(model.elements.plain.kind).toBe("Component");
    expect(model.elements.later.kind).toBe("ComponentQueue");
  });

  it("sets group only on direct members, as Structurizr does", () => {
    const { model } = parse(`
group "A" {
  s = softwareSystem "S" {
    group "B" {
      c = container "C"
    }
    c2 = container "C2" {
      x = component "X"
    }
  }
  p = person "P"
}`);
    expect(model.boundaries.s.properties?.group).toBe("A");
    expect(model.elements.p.properties?.group).toBe("A");
    expect(model.elements.c.properties?.group).toBe("B");
    expect(model.boundaries.c2.properties).toBeUndefined();
    expect(model.elements.x.properties).toBeUndefined();
  });

  it("keeps an explicit group statement over the enclosing group", () => {
    const { model } = parse(`
s = softwareSystem "S" {
  c = container "C" {
    group "G" {
      x = component "X" {
        group "Own"
      }
    }
  }
}`);
    expect(model.elements.x.properties?.group).toBe("Own");
  });

  it("records an empty value for a perspective without one, also in reopens", () => {
    const { model } = parse(`
s = softwareSystem "S"
s {
  perspectives {
    "Ops" "runbook"
  }
}`);
    expect(model.elements.s.properties).toEqual({
      "perspective.Ops": "runbook",
      "perspective.Ops.value": "",
    });
  });
});

describe("Structurizr DSL loader — nesting Structurizr rejects", () => {
  it("warns about a software system inside a software system", () => {
    const r = parse(`
s = softwareSystem "S" {
  t = softwareSystem "T"
}`);
    expect(r.model.elements.t).toBeDefined();
    expect(r.issues).toEqual([
      expect.objectContaining({
        code: "structurizr-incompatible",
        element: "t",
        message: expect.stringContaining(
          'softwareSystem "t" is declared inside softwareSystem "s"',
        ),
      }),
    ]);
  });

  it("warns about containers at model level and inside a group", () => {
    const r = parse(`
c = container "C"
group "G" {
  d = component "D"
}`);
    expect(codes(r)).toEqual([
      "structurizr-incompatible",
      "structurizr-incompatible",
    ]);
    expect(r.issues[0]).toMatchObject({
      message: expect.stringContaining(
        'container "c" is declared at model level',
      ),
    });
  });

  it("does not warn about elements added in a reopen body", () => {
    const r = parse(`
s = softwareSystem "S" {
  a = container "A"
}
s {
  b = container "B"
}`);
    expect(r.issues).toEqual([]);
  });

  it("warns about a group statement outside a component", () => {
    const r = parse(`
s = softwareSystem "S" {
  c = container "C" {
    group "G"
  }
}`);
    expect(r.model.elements.c.properties?.group).toBe("G");
    expect(r.issues).toEqual([
      expect.objectContaining({
        code: "structurizr-incompatible",
        element: "c",
        message: expect.stringContaining("only inside a component"),
      }),
    ]);
  });

  it("drops elements nested in a component and says why", () => {
    const r = parse(`
s = softwareSystem "S" {
  a = container "A" {
    c = component "C" {
      group "G" {
        d = component "D" {
          e = component "E"
        }
      }
    }
  }
}
p = person "P"
p -> d "x"
e -> p "y"`);
    expect(r.model.elements.d).toBeUndefined();
    expect(r.model.elements.e).toBeUndefined();
    expect(codes(r)).toEqual([
      "nested-element-dropped",
      "relationship-destination-not-represented",
      "relationship-source-not-represented",
    ]);
    expect(
      r.issues[0].kind === "loader-warning" && r.issues[0].message,
    ).toContain('component "d" was dropped: it is nested inside component "c"');
    for (const issue of r.issues.slice(1)) {
      expect(issue).toMatchObject({
        message: expect.stringContaining(
          'was dropped because it is nested inside component "c"',
        ),
      });
    }
  });

  it("explains dropped elements in hierarchical scope too", () => {
    const r = parse(
      `
s = softwareSystem "S" {
  a = container "A" {
    c = component "C" {
      d = component "D"
    }
  }
}
p = person "P"
p -> s.a.c.d "x"
s.a.c.d -> p "y"`,
      "!identifiers hierarchical",
    );
    expect(codes(r)).toEqual([
      "nested-element-dropped",
      "relationship-destination-not-resolved",
      "relationship-source-not-resolved",
    ]);
    for (const issue of r.issues.slice(1)) {
      expect(issue).toMatchObject({
        message: expect.stringContaining('"s.a.c.d" was dropped because'),
      });
    }
  });

  it("drops elements nested in a person", () => {
    const r = parse(`
p = person "P" {
  x = softwareSystem "X"
}`);
    expect(r.model.elements.x).toBeUndefined();
    expect(codes(r)).toEqual(["nested-element-dropped"]);
  });
});
