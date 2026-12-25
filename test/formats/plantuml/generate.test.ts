import { generate } from "../../../src/formats/plantuml/generate";
import { parseSource } from "../../../src/formats/plantuml/parser";
import type { ElementSpec } from "../../helpers/makeModel";
import { makeModel } from "../../helpers/makeModel";

const renderModel = (
  containers: ElementSpec[],
  boundaries: Parameters<typeof makeModel>[0]["boundaries"] = [],
  options?: Parameters<typeof generate>[1],
): string => {
  const model = makeModel({ elements: containers, boundaries });
  const output = generate(model, options);
  return output.files[0].content;
};

describe("plantuml generate", () => {
  it("generates valid plantuml with startuml/enduml", () => {
    const result = renderModel([]);
    expect(result).toContain("@startuml");
    expect(result).toContain("@enduml");
    expect(result).toContain("C4_Context.puml");
  });

  it("output has files: [{ path: 'architecture.puml' }]", () => {
    const model = makeModel({});
    const output = generate(model);
    expect(output.files).toHaveLength(1);
    expect(output.files[0].path).toBe("architecture.puml");
  });

  it("renders containers outside boundaries", () => {
    const result = renderModel([{ name: "orders", label: "Orders Service" }]);
    expect(result).toContain('Container(orders, "Orders Service"');
  });

  it("renders ContainerDb kind", () => {
    const result = renderModel([
      { name: "orders_db", label: "Orders DB", kind: "ContainerDb" },
    ]);
    expect(result).toContain('ContainerDb(orders_db, "Orders DB"');
  });

  it("renders System_Ext (kind=System + external=true)", () => {
    const result = renderModel([
      {
        name: "ext_api",
        label: "External API",
        kind: "System",
        external: true,
      },
    ]);
    expect(result).toContain('System_Ext(ext_api, "External API"');
  });

  it("renders System as System, not falling back to Container", () => {
    const result = renderModel([
      { name: "core", label: "Core", kind: "System" },
    ]);
    expect(result).toContain('System(core, "Core"');
    expect(result).not.toMatch(/Container\(core,/);
  });

  it("renders Component as Component, not falling back to Container", () => {
    const result = renderModel([
      { name: "auth_module", label: "Auth Module", kind: "Component" },
    ]);
    expect(result).toContain('Component(auth_module, "Auth Module"');
    expect(result).not.toMatch(/Container\(auth_module,/);
  });

  it("renders Person kind", () => {
    const result = renderModel([
      { name: "user", label: "User", kind: "Person" },
    ]);
    expect(result).toContain('Person(user, "User"');
  });

  it("renders container tags joined with +", () => {
    const result = renderModel([
      { name: "gateway_acl", label: "Gateway ACL", tags: ["acl", "repo"] },
    ]);
    expect(result).toContain('$tags="acl+repo"');
  });

  it("renders relations with technology", () => {
    const result = renderModel([
      {
        name: "orders",
        relations: [{ to: "payments", technology: "REST" }],
      },
      { name: "payments" },
    ]);
    expect(result).toContain('Rel(orders, payments, "", "REST")');
  });

  it("escapes PlantUML Creole markup in generated text arguments", () => {
    const url = "https://gateway.int.com:443/goods/v1";
    const result = renderModel([
      {
        name: "gateway",
        label: "Gateway // Edge",
        properties: { endpoint: url },
        relations: [
          {
            to: "goods",
            description: `GET ${url}`,
            technology: url,
          },
        ],
      },
      { name: "goods" },
    ]);

    expect(result).toContain('Container(gateway, "Gateway ~// Edge")');
    expect(result).toContain('AddProperty("endpoint", "https:~//gateway');
    expect(result).toContain(
      'Rel(gateway, goods, "GET https:~//gateway.int.com:443/goods/v1", "https:~//gateway.int.com:443/goods/v1")',
    );
    expect(result).not.toContain(
      'Rel(gateway, goods, "GET https://gateway.int.com:443/goods/v1", "https://gateway.int.com:443/goods/v1")',
    );

    const parsed = parseSource(result, "generated.puml");
    expect(parsed.parseErrors).toEqual([]);
    const gateway = parsed.model.elements.gateway;
    expect(gateway?.label).toBe("Gateway // Edge");
    expect(gateway?.properties?.endpoint).toBe(url);
    expect(gateway?.relations[0]?.description).toBe(`GET ${url}`);
    expect(gateway?.relations[0]?.technology).toBe(url);
  });

  it("renders async relation tags", () => {
    const result = renderModel([
      {
        name: "orders",
        relations: [{ to: "notifications", tags: ["async"] }],
      },
      { name: "notifications" },
    ]);
    expect(result).toContain('$tags="async"');
  });

  it("renders boundaries with containers inside", () => {
    const result = renderModel(
      [{ name: "orders", label: "Orders" }],
      [
        {
          name: "platform",
          label: "Platform",
          elementNames: ["orders"],
        },
      ],
    );
    expect(result).toContain('System_Boundary(platform, "Platform")');
    expect(result).toContain('Container(orders, "Orders"');
    const lines = result.split("\n");
    const boundaryLine = lines.findIndex((l) =>
      l.includes("System_Boundary(platform"),
    );
    const containerLine = lines.findIndex((l) =>
      l.includes("Container(orders"),
    );
    expect(containerLine).toBeGreaterThan(boundaryLine);
  });

  it("renders nested boundaries", () => {
    const result = renderModel(
      [{ name: "svc", label: "Service" }],
      [
        {
          name: "parent",
          label: "Parent",
          boundaryNames: ["child"],
        },
        { name: "child", label: "Child", elementNames: ["svc"] },
      ],
    );
    // makeModel passes rootBoundaryNames default = all boundaries — but
    // child should not be root if parent contains it. makeModel default
    // covers that case via rootBoundaryNames? Let's verify.
    expect(result).toContain('System_Boundary(parent, "Parent")');
    expect(result).toContain('System_Boundary(child, "Child")');
    expect(result).toContain('Container(svc, "Service"');
  });

  it("sanitises a relation target that names no element", () => {
    const result = renderModel([
      { name: "api", relations: [{ to: "ghost-svc" }] },
    ]);
    expect(result).toContain('Rel(api, ghost_svc, "")');
  });

  it("keeps an element alias `project` without boundaryLabel", () => {
    const result = renderModel([{ name: "project" }]);
    expect(result).toContain('Container(project, "project")');
  });

  it("wraps in project boundary when boundaryLabel is set", () => {
    const model = makeModel({
      elements: [
        { name: "svc", label: "Service" },
        {
          name: "ext",
          label: "Ext",
          kind: "System",
          external: true,
        },
      ],
      boundaries: [{ name: "ctx", label: "Context", elementNames: ["svc"] }],
    });
    const output = generate(model, { boundaryLabel: "My System" });
    const result = output.files[0].content;

    expect(result).toMatchInlineSnapshot(`
      "@startuml
      !include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml
      LAYOUT_WITH_LEGEND()
      AddRelTag("async", \$lineStyle = DottedLine())

      Boundary(project, "My System") {
        System_Boundary(ctx, "Context") {
          Container(svc, "Service")
        }
        System_Ext(ext, "Ext")
      }

      @enduml"
    `);
  });

  it("does NOT emit $tags suffix when container.tags is an empty array", () => {
    const result = renderModel([{ name: "svc", label: "Svc", tags: [] }]);
    expect(result).toContain('Container(svc, "Svc")');
    expect(result).not.toContain("$tags=");
  });

  it("does NOT emit $tags suffix when relation.tags is an empty array", () => {
    const result = renderModel([
      { name: "a", relations: [{ to: "b", tags: [] }] },
      { name: "b" },
    ]);
    expect(result).toContain("Rel(a, b,");
    expect(result).not.toContain("$tags=");
  });

  it("renders a full model end-to-end (regression snapshot)", () => {
    const model = makeModel({
      elements: [
        {
          name: "orders_api",
          label: "Orders API",
          relations: [
            { to: "orders_repo" },
            { to: "ext_payments", technology: "REST", tags: ["async"] },
          ],
        },
        {
          name: "orders_repo",
          label: "Orders Repo",
          tags: ["repo"],
          relations: [{ to: "orders_db", technology: "SQL" }],
        },
        { name: "orders_db", label: "Orders DB", kind: "ContainerDb" },
        {
          name: "ext_payments",
          label: "External Payments",
          kind: "System",
          external: true,
        },
      ],
      boundaries: [
        {
          name: "orders",
          label: "Orders Context",
          elementNames: ["orders_api", "orders_repo", "orders_db"],
        },
      ],
    });

    expect(generate(model).files[0].content).toMatchInlineSnapshot(`
      "@startuml
      !include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml
      LAYOUT_WITH_LEGEND()
      AddRelTag("async", $lineStyle = DottedLine())

      System_Boundary(orders, "Orders Context") {
        Container(orders_api, "Orders API")
        Container(orders_repo, "Orders Repo", $tags="repo")
        ContainerDb(orders_db, "Orders DB")
      }
      System_Ext(ext_payments, "External Payments")

      Rel(orders_api, orders_repo, "")
      Rel(orders_api, ext_payments, "", "REST", $tags="async")
      Rel(orders_repo, orders_db, "", "SQL")
      @enduml"
    `);
  });

  it("does not render boundary containers as standalone", () => {
    const result = renderModel(
      [
        { name: "inside_svc" },
        { name: "ext", label: "External", kind: "System", external: true },
      ],
      [{ name: "ctx", label: "Context", elementNames: ["inside_svc"] }],
    );
    const lines = result.split("\n");
    const insideOccurrences = lines.filter((l) => l.includes("inside_svc"));
    expect(insideOccurrences).toHaveLength(1);
    expect(result).toContain('System_Ext(ext, "External"');
  });
});

describe("plantuml generate — stdlib include and macro fidelity", () => {
  const include = (model: Parameters<typeof generate>[0]): string =>
    /C4-PlantUML\/master\/(\w+)\.puml/u.exec(
      generate(model).files[0].content,
    )?.[1] ?? "";

  it("includes the narrowest stdlib file that defines every macro", () => {
    expect(
      include(makeModel({ elements: [{ name: "u", kind: "Person" }] })),
    ).toBe("C4_Context");
    expect(include(makeModel({ elements: [{ name: "api" }] }))).toBe(
      "C4_Container",
    );
    expect(
      include(makeModel({ boundaries: [{ name: "b", kind: "Container" }] })),
    ).toBe("C4_Container");
    expect(
      include(makeModel({ elements: [{ name: "c", kind: "ComponentQueue" }] })),
    ).toBe("C4_Component");
    expect(
      include(makeModel({ boundaries: [{ name: "b", kind: "Component" }] })),
    ).toBe("C4_Component");
  });

  const reload = (model: Parameters<typeof generate>[0]) =>
    parseSource(generate(model).files[0].content, "out.puml").model;

  it("round-trips boundary description and Component boundaries", () => {
    const model = makeModel({
      elements: [{ name: "c", kind: "Component" }],
      boundaries: [
        {
          name: "shop",
          label: "Shop",
          description: "Online shop",
          boundaryNames: ["scope"],
        },
        {
          name: "scope",
          label: "Scope",
          kind: "Component",
          elementNames: ["c"],
        },
      ],
      rootBoundaryNames: ["shop"],
    });
    const out = generate(model).files[0].content;
    expect(out).toContain(
      'System_Boundary(shop, "Shop", $descr="Online shop") {',
    );
    expect(out).toContain('Boundary(scope, "Scope", $type="Component") {');
    const back = reload(model);
    expect(back.boundaries.shop.description).toBe("Online shop");
    expect(back.boundaries.scope.kind).toBe("Component");
  });

  it("writes SystemDb shape and relation $descr back as macro arguments", () => {
    const model = makeModel({
      elements: [
        {
          name: "a",
          kind: "System",
          relations: [
            {
              to: "b",
              description: "reads",
              properties: { "plantuml.descr": "nightly" },
            },
          ],
        },
        {
          name: "b",
          kind: "System",
          external: true,
          properties: { "plantuml.macro": "SystemDb_Ext" },
        },
      ],
    });
    const out = generate(model).files[0].content;
    expect(out).toContain("SystemDb_Ext(b,");
    expect(out).toContain('Rel(a, b, "reads", $descr="nightly")');
    expect(out).not.toContain("AddProperty");
    const back = reload(model);
    expect(back.elements.b.properties).toEqual({
      "plantuml.macro": "SystemDb_Ext",
    });
    expect(back.elements.a.relations[0].properties).toEqual({
      "plantuml.descr": "nightly",
    });
  });

  it("writes `+` inside a tag as `_` and says so", () => {
    const model = makeModel({
      elements: [
        {
          name: "api",
          tags: ["C++", "core"],
          relations: [{ to: "db", tags: ["a+b"] }],
        },
        { name: "db", tags: ["store"] },
      ],
      boundaries: [{ name: "s", tags: ["x+y"], elementNames: ["api"] }],
    });
    const { files, issues } = generate(model);
    expect(files[0].content).toContain(
      'Container(api, "api", $tags="C__+core")',
    );
    expect(files[0].content).toContain('Rel(api, db, "", $tags="a_b")');
    expect(files[0].content).toContain('$tags="x_y"');
    expect(issues).toEqual([
      {
        source: "plantuml",
        code: "tags-renamed",
        message:
          "C4-PlantUML separates tags with `+`, so it cannot be part of one; tags written differently for: api (`C++` as `C__`), api -> db (`a+b` as `a_b`), s (`x+y` as `x_y`)",
        subjects: ["api", "api -> db", "s"],
      },
    ]);
  });

  it.each([
    [
      { kind: "Container", role: "database", technology: "PG" },
      'ContainerDb(b, "Orders", "PG", "d", $tags="t", $link="https://x.y") {',
    ],
    [
      { kind: "Container", role: "queue" },
      'ContainerQueue(b, "Orders", "", "d", $tags="t", $link="https://x.y") {',
    ],
    [
      { kind: "Container", technology: "Go" },
      'Container(b, "Orders", "Go", "d", $tags="t", $link="https://x.y") {',
    ],
    [
      { kind: "Component", technology: "Go", properties: { owner: "team" } },
      'AddProperty("owner", "team")\nComponent(b, "Orders", "Go", "d", $tags="t", $link="https://x.y") {',
    ],
    [
      {
        kind: "System",
        technology: "SaaS",
        properties: { "plantuml.macro": "SystemDb_Ext" },
      },
      'SystemDb_Ext(b, "Orders", "d", $tags="t", $link="https://x.y", $type="SaaS") {',
    ],
    ...["Person", "Person_Ext"].map(
      (macro) =>
        [
          { kind: "System", properties: { "plantuml.macro": macro } },
          `${macro}(b, "Orders", "d", $tags="t", $link="https://x.y") {`,
        ] as const,
    ),
  ] as const)("keeps %j of a boundary", (more, written) => {
    const base = makeModel({
      elements: [{ name: "a" }, { name: "c", relations: [{ to: "b" }] }],
      boundaries: [
        {
          name: "b",
          label: "Orders",
          description: "d",
          tags: ["t"],
          link: "https://x.y",
          elementNames: ["a"],
        },
      ],
    });
    const boundary = { ...base.boundaries.b, ...more };
    const model = { ...base, boundaries: { b: boundary } };
    const { files, issues } = generate(model);
    expect(files[0].content).toContain(written);
    expect(issues).toBeUndefined();
    const back = parseSource(files[0].content, "x.puml").model.boundaries.b;
    expect({ ...back, sourceLocation: undefined }).toEqual(boundary);
  });

  it("keeps the `*_Boundary` macro where it says everything", () => {
    const content = (more: object) =>
      generate(
        makeModel({
          elements: [{ name: "a" }],
          boundaries: [
            { name: "b", kind: "Container", elementNames: ["a"], ...more },
          ],
        }),
      ).files[0].content;
    expect(content({})).toContain('Container_Boundary(b, "b") {');
    // The name tells the role.
    expect(content({ label: "Orders DB", role: "database" })).toContain(
      'Container_Boundary(b, "Orders DB") {',
    );
  });

  it("reports technology and role of a boundary no macro can hold", () => {
    const { files, issues } = generate(
      makeModel({
        elements: [{ name: "a" }],
        boundaries: [
          {
            name: "e",
            kind: "Enterprise",
            technology: "X",
            elementNames: ["a"],
          },
          { name: "empty", kind: "Container", technology: "PG", role: "queue" },
          { name: "s", kind: "System", role: "database" },
        ],
      }),
    );
    expect(files[0].content).toContain("Enterprise_Boundary(e,");
    expect(files[0].content).toContain(
      'Container_Boundary(empty, "empty", $tags="Queue") {',
    );
    expect(issues).toEqual([
      {
        source: "plantuml",
        code: "boundary-details-dropped",
        message:
          "C4-PlantUML has no place for these on the boundary, not emitted: e: technology `X`; empty: technology `PG`, role `queue` (the tag `Queue` instead); s: role `database`",
        subjects: ["e", "empty", "s"],
      },
    ]);
  });

  it("reports boundary properties it cannot emit", () => {
    const base = makeModel({ boundaries: [{ name: "b" }] });
    const model = {
      ...base,
      boundaries: {
        b: { ...base.boundaries.b, properties: { owner: "team" } },
      },
    };
    expect(generate(model).issues).toEqual([
      expect.objectContaining({
        source: "plantuml",
        code: "boundary-properties-dropped",
        subjects: ["b"],
      }),
    ]);
    expect(generate(base).issues).toBeUndefined();
  });
});
