import { parseSource } from "../../../../src/formats/plantuml/parser";
import { c4PumlParser } from "../../../../src/formats/plantuml/parser/parser";
import { preParse } from "../../../../src/formats/plantuml/parser/preParse";
import { C4PumlLexer } from "../../../../src/formats/plantuml/parser/tokens";
import { toModel } from "../../../../src/formats/plantuml/parser/toModel";
import { buildAst } from "../../../../src/formats/plantuml/parser/visitor";

const FILE = "test.puml";

const lower = (src: string) => {
  const { text } = preParse(src, FILE);
  const lex = C4PumlLexer.tokenize(text);
  c4PumlParser.input = lex.tokens;
  const cst = c4PumlParser.pumlFile();
  const ast = buildAst(cst, FILE);
  return toModel(ast);
};

describe("PUML toModel — element macros → Container", () => {
  it("Container(alias, label, techn, descr) populates Model.elements", () => {
    const src = `@startuml\nContainer(api, "API", "Node.js", "REST gateway")\n@enduml\n`;
    const { model, issues } = lower(src);
    expect(issues).toEqual([]);
    const c = model.elements["api"];
    expect(c).toBeDefined();
    expect(c).toMatchObject({
      name: "api",
      label: "API",
      kind: "Container",
      external: false,
      technology: "Node.js",
      description: "REST gateway",
      tags: [],
    });
    expect(c.sourceLocation?.file).toBe(FILE);
  });

  it("Container_Ext sets external=true on base kind", () => {
    const src = `@startuml\nContainer_Ext(ext, "External")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["ext"]).toMatchObject({
      kind: "Container",
      external: true,
    });
  });

  it("ContainerDb maps to ContainerDb kind", () => {
    const src = `@startuml\nContainerDb(db, "Database")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["db"].kind).toBe("ContainerDb");
  });

  it("SystemDb preserves original C4 shape as metadata", () => {
    const src = `@startuml\nSystemDb(catalog, "Catalog DB")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["catalog"]).toMatchObject({
      kind: "System",
      properties: { "plantuml.macro": "SystemDb" },
    });
  });

  it("Context family uses $type for technology (not $techn)", () => {
    // grammar.md: Person/System/etc. have no $techn slot; $type carries it.
    const src = `@startuml\nPerson(alice, "Alice", "A user", $type="developer")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["alice"]).toMatchObject({
      kind: "Person",
      technology: "developer",
      description: "A user",
    });
  });

  it("Container family uses $techn for technology", () => {
    const src = `@startuml\nContainer(api, "API", $techn="Java 17")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["api"].technology).toBe("Java 17");
  });

  it("$tags parses CSV-style and plus-style", () => {
    const src = `@startuml\nContainer(api, "API", $tags="async,api")\nContainer(svc, "Svc", $tags="alpha+beta")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["api"].tags).toEqual(["async", "api"]);
    expect(model.elements["svc"].tags).toEqual(["alpha", "beta"]);
  });

  it("$link and $sprite populate Container.link / Container.sprite", () => {
    const src = `@startuml\nContainer(api, "API", $link="https://x", $sprite="logo")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["api"].link).toBe("https://x");
    expect(model.elements["api"].sprite).toBe("logo");
  });
});

describe("PUML toModel — relation macros → Container.relations", () => {
  it("Rel(a, b, label, techn) pushes Relation onto source's relations[]", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel(a, b, "calls", "HTTPS")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations).toHaveLength(1);
    expect(model.elements["a"].relations[0]).toMatchObject({
      to: "b",
      description: "calls",
      technology: "HTTPS",
    });
  });

  it("keeps official Rel descr slot separate from tags", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel(a, b, "calls", "HTTPS", "Opens dashboard")\n@enduml\n`;
    const { model } = lower(src);
    const rel = model.elements["a"].relations[0];
    expect(rel.tags).toEqual([]);
    expect(rel.properties?.["plantuml.descr"]).toBe("Opens dashboard");
  });

  it("Rel_Back(a, b) emits a Relation FROM b TO a (semantic swap)", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel_Back(a, b, "answers to")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations).toHaveLength(0);
    expect(model.elements["b"].relations).toHaveLength(1);
    expect(model.elements["b"].relations[0].to).toBe("a");
  });

  it("BiRel(a, b) emits TWO Relations (one each direction)", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nBiRel(a, b, "syncs")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations.map((r) => r.to)).toEqual(["b"]);
    expect(model.elements["b"].relations.map((r) => r.to)).toEqual(["a"]);
  });

  it("RelIndex first positional becomes Relation.order", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRelIndex("3", a, b, "calls")\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations[0].order).toBe(3);
  });

  it("$index=N on plain Rel populates Relation.order", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel(a, b, "calls", $index=2)\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations[0].order).toBe(2);
  });

  it("$index=Index() (sentinel call) leaves order undefined", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel(a, b, "calls", $index=Index())\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["a"].relations[0].order).toBeUndefined();
  });

  it("dangling relation source emits warning without manufacturing a placeholder", () => {
    const src = `@startuml\nContainer(b, "B")\nRel(missing, b, "calls")\n@enduml\n`;
    const { model, issues } = lower(src);
    expect(model.elements["missing"]).toBeUndefined();
    expect(issues).toContainEqual(
      expect.objectContaining({
        kind: "loader-warning",
        source: "plantuml",
        code: "relationship-source-not-resolved",
        element: "missing",
      }),
    );
  });
});

describe("PUML toModel — boundaries", () => {
  it("System_Boundary with nested Container produces Boundary + elementNames", () => {
    const src = `@startuml\nSystem_Boundary(b, "Bank") {\n  Container(api, "API")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"]).toMatchObject({
      name: "b",
      label: "Bank",
      kind: "System",
      elementNames: ["api"],
      boundaryNames: [],
    });
    expect(model.rootBoundaryNames).toEqual(["b"]);
    expect(model.elements["api"]).toBeDefined();
  });

  it("Container_Boundary maps to BoundaryKind.Container", () => {
    const src = `@startuml\nContainer_Boundary(b, "API") {\n  Component(c, "Sign In")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("Container");
  });

  it("Enterprise_Boundary maps to BoundaryKind.Enterprise", () => {
    const src = `@startuml\nEnterprise_Boundary(e, "Co") {\n  System(s, "S")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["e"].kind).toBe("Enterprise");
  });

  it("generic Boundary($type=...) sets kind from $type", () => {
    const src = `@startuml\nBoundary(b, "B", $type="Container") {\n  Component(c, "C")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("Container");
  });

  it("nested boundaries populate boundaryNames and rootBoundaryNames", () => {
    const src = `@startuml\nSystem_Boundary(outer, "Outer") {\n  Container_Boundary(inner, "Inner") {\n    Container(api, "API")\n  }\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.rootBoundaryNames).toEqual(["outer"]);
    expect(model.boundaries["outer"].boundaryNames).toEqual(["inner"]);
    expect(model.boundaries["inner"].elementNames).toEqual(["api"]);
  });
});

describe("PUML toModel — SourceLocation fidelity", () => {
  it("Container.sourceLocation start.offset matches original .puml position", () => {
    const src = `@startuml\nContainer(api, "API")\n@enduml\n`;
    const expected = src.indexOf("Container");
    const { model } = lower(src);
    expect(model.elements["api"].sourceLocation?.start.offset).toBe(expected);
  });

  it("Boundary.sourceLocation spans `{` ... `}` block", () => {
    const src = `@startuml\nSystem_Boundary(b, "B") {\n  Container(api, "API")\n}\n@enduml\n`;
    const startExpected = src.indexOf("System_Boundary");
    const endExpected = src.indexOf("}", startExpected) + 1;
    const loc = lower(src).model.boundaries["b"].sourceLocation;
    expect(loc?.start.offset).toBe(startExpected);
    expect(loc?.end.offset).toBe(endExpected);
  });

  it("Relation.sourceLocation points at the Rel(...) call", () => {
    const src = `@startuml\nContainer(a, "A")\nContainer(b, "B")\nRel(a, b, "calls")\n@enduml\n`;
    const expected = src.indexOf("Rel(");
    const { model } = lower(src);
    expect(model.elements["a"].relations[0].sourceLocation?.start.offset).toBe(
      expected,
    );
  });
});

describe("PUML toModel — real-world fixture flavour", () => {
  it("loads bigbankplc-context shape (Person + System + System_Ext + Rel/Rel_Back)", () => {
    const src = `@startuml
LAYOUT_WITH_LEGEND()

title System Context diagram

Person(customer, "Personal Banking Customer", "A customer of the bank.")
System(banking_system, "Internet Banking System", "Allows customers to view information.")

System_Ext(mail_system, "E-mail system", "Internal MS Exchange.")
System_Ext(mainframe, "Mainframe Banking System", "Stores core info.")

Rel(customer, banking_system, "Uses")
Rel_Back(customer, mail_system, "Sends e-mails to")
Rel_Neighbor(banking_system, mail_system, "Sends e-mails", "SMTP")
Rel(banking_system, mainframe, "Uses")
@enduml
`;
    const { model, issues } = lower(src);
    expect(issues).toEqual([]);
    expect(Object.keys(model.elements).sort()).toEqual([
      "banking_system",
      "customer",
      "mail_system",
      "mainframe",
    ]);
    // Rel_Back(customer, mail_system) → mail_system → customer
    expect(model.elements["mail_system"].relations[0].to).toBe("customer");
    expect(model.elements["mail_system"].external).toBe(true);
  });
});

describe("PUML toModel — argString edge cases", () => {
  it("element with no label leaves Element.label empty (missing positional)", () => {
    // `Container(api)` — only the alias positional is present, so
    // argString(positionals[1]) receives `undefined` and returns
    // undefined; buildElement coalesces label to "".
    const src = `@startuml\nContainer(api)\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["api"]).toMatchObject({
      name: "api",
      label: "",
    });
  });

  it("function-call sprite value does not survive to Element.sprite", () => {
    // `$sprite=RoundedBoxShape()` is a FunctionCallValue; argString
    // returns undefined for it, so the sprite never lands on Model.
    const src = `@startuml\nContainer(api, "API", $sprite=RoundedBoxShape())\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["api"].sprite).toBeUndefined();
  });

  it("a call of a function nobody defines is the text of the argument", () => {
    // PlantUML draws `<$Robot()>`.
    const src = `@startuml\nPerson(alice, "Alice", "user", Robot())\n@enduml\n`;
    const { model } = lower(src);
    expect(model.elements["alice"].sprite).toBe("Robot()");
  });
});

describe("PUML toModel — generic Boundary $type decoding", () => {
  it("generic Boundary($type=Enterprise) decodes kind Enterprise", () => {
    const src = `@startuml\nBoundary(b, "B", $type="Enterprise") {\n  System(s, "S")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("Enterprise");
  });

  it("generic Boundary($type=Component) decodes kind Component", () => {
    const src = `@startuml\nBoundary(b, "B", $type="Component") {\n  Component(c, "C")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("Component");
  });

  it("generic Boundary with positional $type (no named arg) decodes kind", () => {
    // Positional `$type` slot at index 2 for the generic Boundary
    // macro — exercises the typeIdx>=0 positional fallback.
    const src = `@startuml\nBoundary(b, "B", "Enterprise") {\n  System(s, "S")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("Enterprise");
  });

  it("generic Boundary with unknown $type falls back to System kind", () => {
    const src = `@startuml\nBoundary(b, "B", $type="Whatever") {\n  System(s, "S")\n}\n@enduml\n`;
    const { model } = lower(src);
    expect(model.boundaries["b"].kind).toBe("System");
  });
});

describe("PUML toModel — AddProperty and boundaries", () => {
  // C4-PlantUML boundaries print no property table: the rows wait for the
  // next element.
  it.each(["System_Boundary", "Enterprise_Boundary", "Boundary"])(
    "rows before %s go to the element after it",
    (macro) => {
      const src = `@startuml\nAddProperty("zone", "trusted")\n${macro}(b, "B") {\n  Container(api, "API")\n  Container(web, "Web")\n}\n@enduml\n`;
      const { model } = parseSource(src, FILE);
      expect(model.boundaries.b.properties).toBeUndefined();
      expect(model.elements.api.properties).toEqual({ zone: "trusted" });
      expect(model.elements.web.properties).toBeUndefined();
    },
  );

  it.each(['Node(n, "N")', 'Deployment_Node(n, "N") {\n}'])(
    "rows before %s stay with the node",
    (node) => {
      const src = `@startuml\nAddProperty("k", "v")\n${node}\nContainer(a, "A")\n@enduml\n`;
      const { model } = parseSource(src, FILE);
      expect(model.elements.a.properties).toBeUndefined();
    },
  );

  it("leaves boundaries without rows untouched while another picks props up", () => {
    const src = [
      "@startuml",
      'AddProperty("owner", "team-a")',
      'System(b1, "First") {',
      '  Container(api, "API")',
      "}",
      'System_Boundary(b2, "Second") {',
      '  Container(web, "Web")',
      "}",
      "@enduml",
      "",
    ].join("\n");
    const { model } = parseSource(src, FILE);
    expect(model.boundaries.b1.properties).toEqual({ owner: "team-a" });
    expect(model.boundaries.b2.properties).toBeUndefined();
  });
});

describe("PUML toModel — simple constants substitution in argString", () => {
  it("resolves a !define constant used as a bare arg value", () => {
    // bareToken value resolves through the constants map (argString
    // constants?.get branch); end-to-end via parseSource which wires
    // simpleConstants into toModel.
    const src = [
      "@startuml",
      '!define TAG_CRIT "critical"',
      'Container(api, "API", $tags=TAG_CRIT)',
      "@enduml",
      "",
    ].join("\n");
    const { model } = parseSource(src, FILE);
    expect(model.elements["api"].tags).toEqual(["critical"]);
  });
});

describe("PUML toModel — duplicate aliases", () => {
  it("keeps the first declaration and reports duplicate-element-name", () => {
    const src = [
      "@startuml",
      'Container(a, "A", "Go")',
      'Container(a, "A2", "Rust")',
      'Rel(a, a, "self")',
      "@enduml",
    ].join("\n");
    const result = parseSource(src, FILE);
    expect(result.model.elements.a?.label).toBe("A");
    expect(result.model.elements.a?.relations).toHaveLength(1);
    expect(result.issues).toContainEqual({
      kind: "duplicate-element-name",
      name: "a",
    });
  });
});

describe("PUML toModel — named beside positional arguments", () => {
  const AB = 'Container(a, "A")\nContainer(b, "B")\n';
  const load = (body: string) =>
    parseSource(`@startuml\n${body}\n@enduml\n`, FILE).model;

  it.each([
    [
      'Container(x, "X", $techn="Go", "Handles")',
      { label: "X", technology: "Go", description: "Handles" },
    ],
    ['Container(x, $label="X", "Go")', { label: "X", technology: "Go" }],
    [
      'Container($label="X", x, $descr="d", "Java")',
      { label: "X", technology: "Java", description: "d" },
    ],
    [
      'System(x, "X", $tags="t", "d", "", "https://l", "SaaS")',
      {
        description: "d",
        link: "https://l",
        technology: "SaaS",
        tags: ["t"],
      },
    ],
    ['Container(x, $label="first", $label="last")', { label: "last" }],
  ])("%s", (call, expected) => {
    expect(load(call).elements.x).toMatchObject(expected);
  });

  it("binds boundary arguments the same way", () => {
    const { boundaries } = load(
      'Boundary(x, "X", $tags="t", "Container") {\n}\nSystem_Boundary(y, "Y", $tags="t", "https://l")',
    );
    expect(boundaries.x).toMatchObject({ kind: "Container", tags: ["t"] });
    expect(boundaries.y).toMatchObject({ link: "https://l", tags: ["t"] });
  });

  it.each([
    [
      'Rel(a, b, "l", $techn="SQL", "nightly")',
      { technology: "SQL", properties: { "plantuml.descr": "nightly" } },
    ],
    ['Rel($from=a, b, "l")', { description: "l" }],
    ['Rel_Back($from=b, a, "l")', { description: "l" }],
    [
      'BiRel(a, b, $descr="d", "l", "t")',
      { technology: "t", properties: { "plantuml.descr": "d" } },
    ],
    ['Rel(a, b, "l", "t", "d", "", "", "", "7")', { order: 7 }],
    ['Rel_D(a, b, "l", "", "", "", "", "", 8)', { order: 8 }],
    ['RelIndex($e_index="4", $from=a, $to=b, $label="l")', { order: 4 }],
    ['RelIndex_U($e_index="4", a, b, "l")', { order: 4, description: "l" }],
    ['Rel_(2, a, b, "l", $techn="t", "-->>")', { order: 2, technology: "t" }],
    ['BiRel(a, b, "l", "", "", "", "", "", "7")', { order: undefined }],
  ])("%s", (call, expected) => {
    expect(load(AB + call).elements.a.relations[0]).toMatchObject({
      to: "b",
      ...expected,
    });
  });
});

describe("PUML toModel — elements with a body", () => {
  const load = (...lines: string[]) =>
    parseSource(["@startuml", ...lines, "@enduml", ""].join("\n"), FILE);

  it("makes an element that holds others a boundary", () => {
    const { model, parseErrors } = load(
      'System(shop, "Shop", "Sells", $tags="core", $link="https://l") {',
      '  Container(api, "API")',
      '  Rel(shop, web, "starts")',
      "}",
      'Container(web, "Web")',
      'Rel(web, api, "calls")',
      'Rel(web, shop, "opens")',
    );
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["api", "web"]);
    expect(model.rootBoundaryNames).toEqual(["shop"]);
    expect(model.boundaries.shop).toMatchObject({
      label: "Shop",
      kind: "System",
      description: "Sells",
      tags: ["core"],
      link: "https://l",
      elementNames: ["api"],
      relations: [{ to: "web", description: "starts" }],
      sourceLocation: { start: { line: 2 }, end: { line: 5, col: 2 } },
    });
    expect(model.elements.web.relations.map((r) => r.to)).toEqual([
      "api",
      "shop",
    ]);
  });

  it.each([
    ["Container", "Container", undefined],
    ["ContainerDb", "Container", "database"],
    ["ContainerQueue", "Container", "queue"],
    ["Component", "Component", undefined],
    ["ComponentDb_Ext", "Component", "database"],
    ["SystemDb", "System", undefined],
    ["Person", "System", undefined],
  ])("%s becomes a %s boundary, role %s", (macro, kind, role) => {
    const { model } = load(
      'System_Boundary(s, "S") {',
      `${macro}(x, "X") {`,
      'Component(c, "C")',
      "}",
      "}",
    );
    expect(model.boundaries.x).toMatchObject({ kind, elementNames: ["c"] });
    expect(model.boundaries.x.role).toBe(role);
    expect(model.boundaries.s.boundaryNames).toEqual(["x"]);
  });

  it("keeps the technology of a container with components", () => {
    const { model } = load(
      'Container(x, "Orders", "Java") {',
      'Component(c, "C")',
      "}",
    );
    expect(model.boundaries.x.technology).toBe("Java");
  });

  it("treats what an external system holds as external", () => {
    const { model } = load(
      'System_Ext(x, "X") {',
      'Container(c, "C") {',
      'Component(d, "D")',
      "}",
      "}",
    );
    expect(model.elements.d.external).toBe(true);
  });

  it("keeps an element whose body holds no elements", () => {
    const { model, parseErrors } = load(
      'Container(a, "A") {',
      "}",
      'Container(b, "B") {',
      'Rel(a, b, "calls")',
      "}",
    );
    expect(parseErrors).toEqual([]);
    expect(model.boundaries).toEqual({});
    expect(model.elements.a.relations).toHaveLength(1);
    expect(model.elements.a.sourceLocation?.end.line).toBe(2);
  });

  it("keeps what is inside an element without an alias", () => {
    const { model } = load("Container() {", 'Component(c, "C")', "}");
    expect(Object.keys(model.elements)).toEqual(["c"]);
  });

  it("attaches AddProperty rows to it", () => {
    const { model } = load(
      'AddProperty("k", "v")',
      'Container(a, "A") {',
      'Component(c, "C")',
      "}",
    );
    expect(model.boundaries.a.properties).toEqual({ k: "v" });
  });

  it("refuses a body on the next line, as PlantUML does", () => {
    const { parseErrors } = load('System(s, "S")', "{", "}");
    expect(parseErrors[0]).toMatchObject({ line: 3, column: 1 });
    expect(parseErrors[0].message).toContain("found --> '{' <--");
  });
});

describe("PUML toModel — unquoted text with parentheses", () => {
  it.each([
    ["Container(a, API (v2), Go)", "API (v2)", "Go", ""],
    ["Container(a, API(v2), Go)", "API(v2)", "Go", ""],
    ["Container(a, (v2) core)", "(v2) core", undefined, ""],
    ["Container(a, Orders (v2) core, Go)", "Orders (v2) core", "Go", ""],
    [
      "Container(a, Orders (new), Go, handles (all, old) things)",
      "Orders (new)",
      "Go",
      "handles (all, old) things",
    ],
    ["Container(a, f (g (h)))", "f (g (h))", undefined, ""],
    ["Container(a, login(), Go, uses JWT())", "login()", "Go", "uses JWT()"],
    ["Container(a, A, sign(), x())", "A", "sign()", "x()"],
    ["Container(a, A, Index(), x)", "A", undefined, "x"],
    ['Container(a, A, Go, does "x" (y))', "A", "Go", 'does "x" (y)'],
    [
      "Container(a, the user's (new) app, Go)",
      "the user's (new) app",
      "Go",
      "",
    ],
    ["Container(a, f (b's d)) ' it's (a comment", "f (b's d)", undefined, ""],
    [
      "Container(a,\n  Main Container (v2),\n  Go)",
      "Main Container (v2)",
      "Go",
      "",
    ],
  ])("%s", (call, label, technology, description) => {
    const { model, parseErrors } = parseSource(
      `@startuml\n${call}\n@enduml\n`,
      FILE,
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({ label, technology, description });
  });

  it.each([
    ['Container(a, "A"', 'Container(b, "B")'],
    ["Container(a, Api", "Container(b, B)"],
    ["Container(a, Api", "Unknown(b, B)"],
    ['Container(a, Api "x"', "Container(b, B)"],
  ])("a call missing its `)` is still reported at the next one", (...lines) => {
    const { parseErrors } = parseSource(
      ["@startuml", ...lines, "@enduml", ""].join("\n"),
      FILE,
    );
    expect(parseErrors[0]).toMatchObject({ line: 3, column: 1 });
    expect(parseErrors[0].message).toContain("type --> RParen <--");
  });

  it("takes an empty named value like an empty positional", () => {
    const { model, parseErrors } = parseSource(
      '@startuml\nContainer(a, "A", $techn=, $descr="d")\nRel(a, a, "x", $tags=)\n@enduml\n',
      FILE,
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      technology: "",
      description: "d",
    });
    expect(model.elements.a.relations[0].tags).toEqual([]);
  });
});

describe("PUML syntax errors", () => {
  it.each([
    ["Container(a, %f)", 14, "an argument value", "%f"],
    ['Container(a, "A", $techn=%f)', 26, "an argument value", "%f"],
    ["Container(a, =)", 14, "RParen", "="],
    ["Container(a, $techn==)", 21, "RParen", "="],
    ["Container(a, f({))", 16, "RParen", "{"],
    ["Container(a, f(b", 1, "RParen", "@enduml"],
    ['Container(a, "A" (b))', 18, "RParen", "("],
    ["Container", 1, "LParen", "@enduml"],
    ["Rel a, b", 5, "LParen", "a"],
    ["Boundary", 1, "LParen", "@enduml"],
  ])(
    "%s: short, with the place and what was found",
    (line, column, ...parts) => {
      const { parseErrors } = parseSource(
        `@startuml\n${line}\n@enduml\n`,
        FILE,
      );
      expect(parseErrors[0]).toMatchObject({ column });
      for (const { message } of parseErrors) {
        expect(message.length).toBeLessThan(120);
      }
      expect(parseErrors[0].message).toContain(parts[0]);
      expect(parseErrors[0].message).toContain(`'${parts[1]}'`);
    },
  );
});

describe("PUML toModel — external and shaped bodies", () => {
  it.each([
    ["System_Ext", "System_Ext"],
    ["SystemDb", "SystemDb"],
    ["ContainerQueue_Ext", "ContainerQueue_Ext"],
    ["Person", "Person"],
    ["Person_Ext", "Person_Ext"],
    ["Container", undefined],
  ])("%s keeps its macro", (macro, recorded) => {
    const { model } = parseSource(
      `@startuml\n${macro}(s, "S") {\nComponent(c, "C")\n}\n@enduml\n`,
      FILE,
    );
    expect(model.boundaries.s.properties?.["plantuml.macro"]).toBe(recorded);
    expect(model.elements.c.external).toBe(macro.endsWith("_Ext"));
  });
});

describe("PUML toModel — generic Rel_ and calls without their ends", () => {
  const relationsOf = (call: string) => {
    const { model, issues } = parseSource(
      `@startuml\nContainer(a, "A")\nContainer(b, "B")\n${call}\n@enduml\n`,
      FILE,
    );
    const { a, b } = model.elements;
    return {
      issues: issues.map((i) => ("message" in i ? i.message : i.kind)),
      relations: [a, b].flatMap((e) =>
        e.relations.map((r) => [
          e.name,
          r.to,
          r.description,
          r.technology,
          r.order,
        ]),
      ),
    };
  };

  it.each([
    [
      'Rel_($alias1=a, $alias2=b, $label="L", $direction="-->>")',
      ["a", "b", "L", undefined, undefined],
    ],
    [
      'Rel_(a, b, $label="L", $techn="T", $direction="-->>")',
      ["a", "b", "L", "T", undefined],
    ],
    ['Rel_($label="L", a, b, "-->>")', ["a", "b", "L", undefined, undefined]],
    [
      'Rel_($direction="-->>", a, b, "L", "T")',
      ["a", "b", "L", "T", undefined],
    ],
    ['Rel_($alias2=a, b, "L", "-->>")', ["b", "a", "L", undefined, undefined]],
    [
      'Rel_($e_index=4, $alias1=a, $alias2=b, $label="L", $direction="-->>")',
      ["a", "b", "L", undefined, 4],
    ],
    ['Rel_(4, a, b, "L", $direction="-->>")', ["a", "b", "L", undefined, 4]],
    ['Rel_(4, a, b, "L", "T", "-->>")', ["a", "b", "L", "T", 4]],
  ])("%s", (call, relation) => {
    expect(relationsOf(call)).toEqual({ issues: [], relations: [relation] });
  });

  it.each([
    ["Rel(a)", "Rel at line 4 does not name both of its ends — left out."],
    [
      'Rel_($alias2=b, $label="x", $direction="-->")',
      "Rel_ at line 4 does not name both of its ends — left out.",
    ],
    [
      'Rel($to=b, $label="x")',
      "Rel at line 4 does not name both of its ends — left out.",
    ],
    ['Container($label="x")', "Container at line 4 has no alias — left out."],
  ])("reports %s", (call, message) => {
    expect(relationsOf(call)).toEqual({ issues: [message], relations: [] });
  });
});

describe("PUML toModel — a backslash before the closing quote", () => {
  it.each([
    // The first quote closes the string, as in PlantUML.
    [String.raw`"C:\srv\"`, [String.raw`C:\srv` + "\\"]],
    [String.raw`"C:\srv\", "Go"`, [String.raw`C:\srv` + "\\", "Go"]],
    [String.raw`"a\", "b\"`, ["a\\", "b\\"]],
    [String.raw`"a\", $techn="b"`, ["a\\", "b"]],
    [String.raw`"a\", "", "d"`, ["a\\", "", "d"]],
    [String.raw`"a\\", "b"`, ["a\\", "b"]],
    // Written by older versions of aact.
    [String.raw`"say \"hi\""`, ['say "hi"']],
    [String.raw`"say \"hi\", ok", "Go"`, ['say "hi", ok', "Go"]],
    [String.raw`"\"a\" (b) {", "\"c\""`, ['"a" (b) {', '"c"']],
  ])("%s", (args, [label, technology, description = ""]) => {
    const { model, parseErrors } = parseSource(
      `@startuml\nSystem_Boundary(s, "S") {\nContainer(a, ${args})\n}\nContainer(z, "Z")\n@enduml\n`,
      FILE,
    );
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a", "z"]);
    expect(model.elements.a).toMatchObject({ label, description });
    expect(model.elements.a.technology ?? undefined).toBe(technology);
  });
});
