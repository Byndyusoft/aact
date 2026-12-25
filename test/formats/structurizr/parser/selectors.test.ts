import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (model: string, directives = "") =>
  parseSource(`workspace {\n${directives}\nmodel {\n${model}\n}\n}`, "w.dsl");

const codes = (issues: readonly object[]): (string | undefined)[] =>
  issues.map((i) => (i as { code?: string }).code);

const SHOP = `
  user = person "User"
  mail = softwareSystem "Mail" { tags "External" }
  box = element "Box"
  crew = group "Crew" {
    ops = person "Ops"
  }
  shop = softwareSystem "Shop" {
    api = container "API" "" "Go" "Core,Public" {
      properties { owner checkout }
    }
    web = container "Web" "" "TypeScript" "Public"
    db = container "Database" "" "PostgreSQL"
    pay = container "Payments" {
      card = component "Card" "" "Go"
    }
  }
  calls = user -> web "Opens"
  web -> api "Calls" "HTTPS" "Sync"
  api -> db "Reads" "SQL" "Sync,Data"
  api -> mail "Sends" {
    properties { kind smtp }
  }
`;

const tagged = (expression: string): string[] => {
  const { model, parseErrors } = parse(
    `${SHOP}\n!elements "${expression}" { tag Hit }`,
  );
  expect(parseErrors).toEqual([]);
  return [...Object.values(model.elements), ...Object.values(model.boundaries)]
    .filter((e) => e.tags.includes("Hit"))
    .map((e) => e.name)
    .sort();
};

const taggedRelations = (expression: string): string[] => {
  const { model, parseErrors } = parse(
    `${SHOP}\n!relationships "${expression}" { tag Hit }`,
  );
  expect(parseErrors).toEqual([]);
  return Object.values(model.elements)
    .flatMap((e) =>
      e.relations
        .filter((r) => r.tags.includes("Hit"))
        .map((r) => `${e.name}->${r.to}`),
    )
    .sort();
};

describe("Structurizr selectors — expressions", () => {
  it.each([
    ["element.type==Container", ["api", "db", "pay", "web"]],
    ["element.type==softwareSystem", ["mail", "shop"]],
    ["element.type==person", ["ops", "user"]],
    ["element.type==component", ["card"]],
    ["element.type==custom", ["box"]],
    ["element.tag==Public", ["api", "web"]],
    ["element.tag==Core,Public", ["api"]],
    // Structurizr's own tags count although the Model does not keep them.
    ["element.tag==Component", ["card"]],
    ["element.tag!=Element", []],
    [
      "element.tag!=Public",
      ["box", "card", "db", "mail", "ops", "pay", "shop", "user"],
    ],
    ["element.technology==Go", ["api", "card"]],
    ["element.technology!=Go", ["db", "pay", "web"]],
    ["element.properties[owner]==checkout", ["api"]],
    ["element.parent==shop", ["api", "db", "pay", "web"]],
    ["element.group==Crew", ["ops"]],
    ["element==api", ["api"]],
    ["element!=element.tag==Element", []],
    ["element.parent==shop && element.tag==Public", ["api", "web"]],
    [
      "element.type==component || element.type==person",
      ["card", "ops", "user"],
    ],
    ["->api", ["api", "web"]],
    ["api->", ["api", "db", "mail"]],
    ["->api->", ["api", "db", "mail", "web"]],
    ["->element.tag==Core->", ["api", "db", "mail", "web"]],
    // An arrow counts before the value of an attribute.
    ["element.type==Component->", ["card"]],
    ["element.technology==Go->", ["api", "card", "db", "mail"]],
    ["->element.parent==shop->", ["api", "db", "mail", "pay", "user", "web"]],
    ["element!=api->", ["box", "card", "ops", "pay", "shop", "user", "web"]],
    ["crew", ["ops"]],
  ])("%s", (expression, names) => {
    expect(tagged(expression)).toEqual(names);
  });

  it.each([
    ["*", ["api->db", "api->mail", "user->web", "web->api"]],
    ["*->*", ["api->db", "api->mail", "user->web", "web->api"]],
    ["relationship==*", ["api->db", "api->mail", "user->web", "web->api"]],
    ["api->*", ["api->db", "api->mail"]],
    ["*->api", ["web->api"]],
    ["web->api", ["web->api"]],
    ["relationship==web->api", ["web->api"]],
    ["relationship.tag==Sync", ["api->db", "web->api"]],
    ["relationship.tag!=Sync", ["api->mail", "user->web"]],
    ["relationship.properties[kind]==smtp", ["api->mail"]],
    ["relationship.source==api", ["api->db", "api->mail"]],
    ["relationship.destination==element.tag==Core", ["web->api"]],
    ["element.parent==shop -> element.parent==shop", ["api->db", "web->api"]],
    ["element.type==person->*", ["user->web"]],
    ["*->* && relationship.tag==Data", ["api->db"]],
    ["calls", ["user->web"]],
  ])("%s", (expression, edges) => {
    expect(taggedRelations(expression)).toEqual(edges);
  });
});

describe("Structurizr selectors — bodies", () => {
  it("applies `!elements` to every match, with `this` as the match", () => {
    const { model, parseErrors } = parse(`${SHOP}
      !elements element.parent==shop {
        url https://example.com
        properties { tier backend }
        -> mail "Reports"
        user -> this "Inspects"
      }`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.web).toMatchObject({
      link: "https://example.com",
      properties: { tier: "backend" },
    });
    expect(model.boundaries.pay?.properties).toEqual({ tier: "backend" });
    const reports = [
      ...Object.values(model.elements),
      ...Object.values(model.boundaries),
    ].filter((e) =>
      e.relations?.some((r) => r.to === "mail" && r.description === "Reports"),
    );
    expect(reports.map((e) => e.name).sort()).toEqual([
      "api",
      "db",
      "pay",
      "web",
    ]);
    expect(
      model.elements.user?.relations
        .filter((r) => r.description === "Inspects")
        .map((r) => r.to),
    ).toEqual(["pay", "api", "web", "db"]);
  });

  it("finds an element by its canonical name", () => {
    const { model, issues } = parse(`${SHOP}
      !element "Component://Shop.Payments.Card" { tag Hit }
      alias = !element "Container://Shop.API" { technology Rust }
      alias -> user "Notifies"`);
    expect(model.elements.card?.tags).toEqual(["Hit"]);
    expect(model.elements.api?.technology).toBe("Rust");
    expect(model.elements.api?.relations.map((r) => r.to)).toContain("user");
    expect(codes(issues)).not.toContain("selector-not-applied");
  });

  it("finds a relationship by identifier and by canonical name", () => {
    const { model } = parse(`${SHOP}
      !relationship calls { tag ById }
      !relationship "Relationship://Container://Shop.Web -> Container://Shop.API (Calls)" {
        tag ByName
        url https://example.com
      }`);
    expect(model.elements.user?.relations[0]?.tags).toEqual(["ById"]);
    expect(model.elements.web?.relations[0]).toMatchObject({
      tags: ["Sync", "ByName"],
      link: "https://example.com",
    });
  });

  it("adds children, turning a leaf into a boundary", () => {
    const { model, issues } = parse(`
      user = person "User"
      outer = softwareSystem "Outer" {
        api = container "API" "Serves" {
          tags "External"
          -> user "Answers"
        }
      }
      !element api {
        handler = component "Handler"
        group "Jobs" {
          worker = component "Worker"
        }
      }`);
    expect(model.boundaries.outer).toMatchObject({
      elementNames: [],
      boundaryNames: ["api"],
    });
    expect(model.boundaries.api).toMatchObject({
      kind: "Container",
      description: "Serves",
      elementNames: ["handler", "worker"],
    });
    expect(model.elements.handler?.external).toBe(true);
    expect(model.elements.worker?.properties?.group).toBe("Jobs");
    expect(model.boundaries.api?.relations).toEqual([
      expect.objectContaining({ to: "user", description: "Answers" }),
    ]);
    expect(codes(issues)).toEqual([]);
  });

  it("keeps grandchildren out of the reopened element", () => {
    const { model } = parse(`
      shop = softwareSystem "Shop" { web = container "Web" }
      !element shop {
        api = container "API" {
          handler = component "Handler"
        }
      }`);
    expect(model.boundaries.shop).toMatchObject({
      elementNames: ["web"],
      boundaryNames: ["api"],
    });
  });

  it("drops children of an element that cannot have any", () => {
    const { model, issues } = parse(`
      user = person "User"
      !element user { hat = container "Hat" }`);
    expect(Object.keys(model.elements)).toEqual(["user"]);
    expect(codes(issues)).toEqual(["nested-element-dropped"]);
  });

  it("puts an element into the group around the selector", () => {
    const { model } = parse(`
      user = person "User"
      shop = softwareSystem "Shop" { web = container "Web" }
      staff = group "Staff" {
        !element user { }
        !element shop
      }`);
    expect(model.elements.user?.properties?.group).toBe("Staff");
    expect(model.boundaries.shop?.properties?.group).toBe("Staff");
  });

  it("resolves references relative to the element it is written in", () => {
    const { model, issues } = parse(
      `a = softwareSystem "A" {
         b = container "B" {
           c = component "C"
           !element c { tag One }
         }
         !element b.c { tag Two }
         !element b { !element c { tag Three } }
       }
       !element a.b.c { tag Four }`,
      "!identifiers hierarchical",
    );
    expect(model.elements["a.b.c"]?.tags).toEqual([
      "One",
      "Two",
      "Three",
      "Four",
    ]);
    expect(issues).toEqual([]);
  });

  it("accepts the brace on the next line", () => {
    const { model, parseErrors } = parse(`
      user = person "User"
      !elements element.type==person
      {
        tag Hit
      }`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.user?.tags).toEqual(["Hit"]);
  });

  it.each([
    ["!element nobody { tag x }", "no such element"],
    ["!relationship nothing { tag x }", "no such relationship"],
    ["!elements element.tag==Nope { tag x }", "selects no elements"],
    ["!relationships user->mail { tag x }", "selects no relationships"],
    ["!elements element.parent==nobody { tag x }", '"nobody"'],
    ["!elements nobody { tag x }", '"nobody"'],
    [
      '!elements element.type==person { x = container "X" }',
      "cannot be declared",
    ],
  ])("reports %s", (selector, message) => {
    const { issues, parseErrors } = parse(`${SHOP}\n${selector}`);
    expect(parseErrors).toEqual([]);
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: "selector-not-applied",
        message: expect.stringContaining(message) as string,
      }),
    );
  });
});

describe("Structurizr statements — bare words", () => {
  it("reads unquoted values", () => {
    const { model, parseErrors } = parseSource(
      `workspace {
        !const "NAME" Shop
        name Atlas
        description Overview
        model {
          shop = softwareSystem "\${NAME}" {
            api = container "API" {
              description Serves
              technology Go
              tags Core Public
              url docs/api
              properties {
                name value
                type container
              }
            }
          }
        }
      }`,
      "w.dsl",
    );
    expect(parseErrors).toEqual([]);
    expect(model.workspace).toEqual({ name: "Atlas", description: "Overview" });
    expect(model.boundaries.shop?.label).toBe("Shop");
    expect(model.elements.api).toMatchObject({
      description: "Serves",
      technology: "Go",
      tags: ["Core", "Public"],
      link: "docs/api",
      properties: { name: "value", type: "container" },
    });
  });

  it.each([
    ["", "->s", ["p", "s"]],
    ["", "p->", ["a", "p", "s"]],
    ["", "->s->", ["p", "s", "t"]],
    ["", "->t", ["a", "b", "s", "t"]],
    ["", "b->", ["b", "t"]],
    ["!impliedRelationships true", "->s", ["p", "s"]],
    ["!impliedRelationships false", "->s", ["s"]],
    ["!impliedRelationships false", "p->", ["a", "p"]],
  ])(
    "%s couples implied relationships in %s",
    (directive, expression, names) => {
      const { model } = parse(`
    ${directive}
    p = person "P"
    t = softwareSystem "T"
    s = softwareSystem "S" {
      a = container "A"
      b = container "B"
    }
    p -> a
    a -> b
    b -> t
    a -> t
    !elements "${expression}" {
      tags "hit"
    }`);
      const hit = [
        ...Object.values(model.elements),
        ...Object.values(model.boundaries),
      ].filter((e) => e.tags.includes("hit"));
      expect(hit.map((e) => e.name).sort()).toEqual(names);
    },
  );
});
