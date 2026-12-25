import { generate } from "../../../src/formats/structurizr/generate";
import { parseSource } from "../../../src/formats/structurizr/parser";
import type { Boundary, Element } from "../../../src/model";
import { buildModel } from "../../../src/model";
import { makeModel } from "../../helpers/makeModel";

const emit = (model: Parameters<typeof generate>[0]) =>
  generate(model).files[0].content;

const roundTrip = (dsl: string) => {
  const first = parseSource(dsl, "in.dsl");
  expect(first.parseErrors).toEqual([]);
  const emitted = emit(first.model);
  const second = parseSource(emitted, "out.dsl");
  expect(second.parseErrors).toEqual([]);
  return { first, emitted, second };
};

describe("Structurizr generator — workspace header", () => {
  it("emits a bare workspace + model when no metadata", () => {
    const { model } = buildModel({
      elements: [],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain("workspace {");
    expect(out).toContain("model {");
  });

  it("includes name + description positionals when present", () => {
    const { model } = buildModel({
      elements: [],
      boundaries: [],
      rootBoundaryNames: [],
      workspace: { name: "Big Bank", description: "Demo" },
    });
    const out = emit(model);
    expect(out).toContain('workspace "Big Bank" "Demo" {');
  });

  it("emits `extends` after positionals", () => {
    const { model } = buildModel({
      elements: [],
      boundaries: [],
      rootBoundaryNames: [],
      workspace: {
        name: "X",
        description: "Y",
        extendsTarget: "https://example/base.dsl",
      },
    });
    const out = emit(model);
    expect(out).toMatch(
      /workspace "X" "Y" extends "https:\/\/example\/base\.dsl" \{/,
    );
  });
});

describe("Structurizr generator — elements", () => {
  it("emits leaf elements with bare assignment form", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "alice",
          label: "Alice",
          kind: "Person",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toMatch(/alice = person "Alice"/);
  });

  it("emits a body block when description / technology / tags present", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "Customer-facing API",
          technology: "Spring Boot",
          tags: ["Application"],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('api = container "API" {');
    expect(out).toContain('description "Customer-facing API"');
    expect(out).toContain('technology "Spring Boot"');
    expect(out).toContain('tags "Application"');
  });

  it("emits external systems with the External tag", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "stripe",
          label: "Stripe",
          kind: "System",
          external: true,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('tags "External"');
  });

  it("emits properties { ... } and perspectives { ... } separately", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
          properties: {
            "custom.key": "value",
            "perspective.Security": "encrypted in transit",
            "perspective.Security.value": "TLS",
          },
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain("properties {");
    expect(out).toContain('"custom.key" "value"');
    expect(out).toContain("perspectives {");
    expect(out).toContain('Security "encrypted in transit" "TLS"');
  });
});

describe("Structurizr generator — boundaries", () => {
  it("nests child elements inside softwareSystem boundary", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
        {
          name: "db",
          label: "DB",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [
        {
          name: "bank",
          label: "Bank",
          kind: "System",
          tags: [],
          elementNames: ["api", "db"],
          boundaryNames: [],
        },
      ],
      rootBoundaryNames: ["bank"],
    });
    const out = emit(model);
    expect(out).toContain('bank = softwareSystem "Bank" {');
    expect(out).toContain('api = container "API"');
    expect(out).toContain('db = container "DB"');
    // Element decls appear AFTER boundary open line.
    expect(out.indexOf("bank =")).toBeLessThan(out.indexOf("api ="));
  });
});

describe("Structurizr generator — relationships", () => {
  it("emits explicit relations at model scope", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [{ to: "db", description: "reads/writes", tags: [] }],
        },
        {
          name: "db",
          label: "DB",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('api -> db "reads/writes"');
  });

  it("emits technology positional only when set, with description placeholder", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "a",
          label: "A",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [{ to: "b", technology: "HTTPS", tags: [] }],
        },
        {
          name: "b",
          label: "B",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('a -> b "" "HTTPS"');
  });
});

describe("Structurizr generator — round-trip parity", () => {
  it("simple workspace + nested system survives round-trip", () => {
    const dsl = `workspace "Demo" "Round-trip test" {
      model {
        bank = softwareSystem "Bank" {
          api = container "API" "Customer-facing API" "Spring Boot"
          db = container "Database" "" "PostgreSQL"
          api -> db "reads/writes"
        }
        customer = person "Customer"
        customer -> bank "uses"
      }
    }`;
    const { first, second } = roundTrip(dsl);
    expect(second.model.workspace).toEqual(first.model.workspace);
    expect(Object.keys(second.model.elements).sort()).toEqual(
      Object.keys(first.model.elements).sort(),
    );
    expect(Object.keys(second.model.boundaries).sort()).toEqual(
      Object.keys(first.model.boundaries).sort(),
    );
    const apiFirst = first.model.elements["api"];
    const apiSecond = second.model.elements["api"];
    expect(apiSecond?.label).toBe(apiFirst?.label);
    expect(apiSecond?.description).toBe(apiFirst?.description);
    expect(apiSecond?.technology).toBe(apiFirst?.technology);
    // Tags: round-trip preserves the set (modulo default-tag set
    // which is identical on both sides).
    expect([...apiSecond.tags].sort()).toEqual([...apiFirst.tags].sort());
  });

  it("perspectives survive round-trip via reconstructed perspectives { } block", () => {
    const dsl = `workspace {
      model {
        s = softwareSystem "S" {
          api = container "API" {
            perspectives {
              Security "encrypted in transit" "TLS 1.3"
              Scalability "horizontal scaling"
            }
          }
        }
      }
    }`;
    const { first, second } = roundTrip(dsl);
    const apiFirst = first.model.elements["api"];
    const apiSecond = second.model.elements["api"];
    expect(apiSecond?.properties?.["perspective.Security"]).toBe(
      apiFirst?.properties?.["perspective.Security"],
    );
    expect(apiSecond?.properties?.["perspective.Security.value"]).toBe(
      apiFirst?.properties?.["perspective.Security.value"],
    );
    expect(apiSecond?.properties?.["perspective.Scalability"]).toBe(
      apiFirst?.properties?.["perspective.Scalability"],
    );
  });

  it("external systems survive round-trip via External tag", () => {
    const dsl = `workspace {
      model {
        stripe = softwareSystem "Stripe" {
          tags "External"
        }
      }
    }`;
    const { first, second } = roundTrip(dsl);
    expect(second.model.elements["stripe"]?.external).toBe(
      first.model.elements["stripe"]?.external,
    );
    expect(second.model.elements["stripe"]?.external).toBe(true);
  });
});

describe("Structurizr generator — element kinds", () => {
  it("emits Component-kind elements with the `component` keyword", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "router",
          label: "Router",
          kind: "Component",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
        {
          name: "store",
          label: "Store",
          kind: "ComponentDb",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
        {
          name: "bus",
          label: "Bus",
          kind: "ComponentQueue",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    // All three component specialisations collapse to the `component`
    // keyword (generate.ts:dslKindForElement Component/Db/Queue branch).
    expect(out).toContain('router = component "Router"');
    expect(out).toContain('store = component "Store"');
    expect(out).toContain('bus = component "Bus"');
  });
});

describe("Structurizr generator — boundary kinds", () => {
  it("emits a Container-kind boundary nesting a Component-kind boundary", () => {
    // A Component boundary has no element form: it becomes a group
    // inside the container. The root-level container gets a
    // synthesized software system.
    const { model } = buildModel({
      elements: [
        {
          name: "handler",
          label: "Handler",
          kind: "Component",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          tags: [],
          elementNames: [],
          boundaryNames: ["web"],
        },
        {
          name: "web",
          label: "Web Layer",
          kind: "Component",
          tags: [],
          elementNames: ["handler"],
          boundaryNames: [],
        },
      ],
      rootBoundaryNames: ["api"],
    });
    const out = emit(model);
    expect(out).toContain(
      'softwareSystem = softwareSystem "Software System" {',
    );
    expect(out).toContain('api = container "API" {');
    expect(out).toContain('group "Web Layer" {');
    expect(out).not.toContain("web =");
    expect(out).toContain('handler = component "Handler"');
    expect(out.indexOf("api =")).toBeLessThan(out.indexOf('group "Web'));
    expect(out.indexOf('group "Web')).toBeLessThan(out.indexOf("handler ="));
  });

  it("maps an Enterprise boundary to a group", () => {
    // Reference dropped the `enterprise` keyword; a group is the only
    // structure left that can hold software systems.
    const { model } = buildModel({
      elements: [
        {
          name: "internal",
          label: "Internal System",
          kind: "System",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [
        {
          name: "acme",
          label: "Acme Corp",
          kind: "Enterprise",
          tags: [],
          elementNames: ["internal"],
          boundaryNames: [],
        },
      ],
      rootBoundaryNames: ["acme"],
    });
    const result = generate(model);
    const out = result.files[0].content;
    expect(out).toContain('group "Acme Corp" {');
    expect(out).toContain('internal = softwareSystem "Internal System"');
    expect(out).not.toContain("acme =");
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: "boundaries-flattened",
        subjects: ["acme"],
      }),
    ]);
  });
});

describe("Structurizr generator — body lines", () => {
  it("emits a `url` line when the element carries a link", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
          link: "https://wiki.example.com/api",
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('url "https://wiki.example.com/api"');
  });

  it("renders the `group` pseudo-property as a structural group line", () => {
    // The `group` key is split out of the property bag by
    // extractProperties and rendered as a `group "..."` line rather
    // than inside the `properties { }` block.
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
          properties: { group: "Backend", region: "eu" },
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain('group "Backend" {');
    expect(out.indexOf('group "Backend" {')).toBeLessThan(
      out.indexOf('api = container "API"'),
    );
    // The `group` key must NOT leak into the regular properties block.
    expect(out).not.toContain('"group" "Backend"');
    expect(out).toContain('"region" "eu"');
  });
});

const withoutLocations = (model: unknown): unknown =>
  JSON.parse(
    JSON.stringify(model, (key, value: unknown) =>
      key === "sourceLocation" ? undefined : value,
    ),
  );

const DECLARATION_KEYWORDS = /^(?:person|softwareSystem|container|component) /u;
/** The left-hand side of every `<id> = <kind> …` declaration. */
const declaredIdentifiers = (dsl: string): string[] =>
  dsl
    .split("\n")
    .map((line) => line.trim().split(" = "))
    .filter((parts) => parts.length > 1 && DECLARATION_KEYWORDS.test(parts[1]))
    .map((parts) => parts[0]);

describe("Structurizr generator — DSL → model → DSL → model", () => {
  it("round-trips a hierarchical model with escapes and relation bodies", () => {
    const dsl = String.raw`workspace {
      !identifiers hierarchical
      model {
        u = person "User" "path C:\temp \"quoted\" line\nbreak"
        ss = softwareSystem "SS" {
          api = container "API" "d" {
            ctl = component "Ctl"
          }
          db = container "DB"
        }
        u -> ss.api "uses" "HTTPS" "t1" {
          url "https://example.com/rel"
          properties {
            "owner" "team-a"
          }
          perspectives {
            security "TLS" "high"
          }
        }
        ss.api.ctl -> ss.db "reads"
      }
    }`;
    const { first, emitted, second } = roundTrip(dsl);
    expect(first.model.elements["u"].description).toBe(
      'path C:\\temp "quoted" line\nbreak',
    );
    expect(withoutLocations(second.model)).toEqual(
      withoutLocations(first.model),
    );
    // Every declared identifier is one the reference parser accepts.
    expect(emitted).toContain("!identifiers hierarchical");
    const declared = declaredIdentifiers(emitted);
    expect(declared).toEqual(
      expect.arrayContaining(["ss", "api", "ctl", "db", "u"]),
    );
    for (const id of declared) expect(id).toMatch(/^\w[a-zA-Z0-9_-]*$/u);
    // A third pass is a fixed point.
    expect(emit(second.model)).toBe(emitted);
  });

  it("round-trips a flat model with relation url and properties", () => {
    const dsl = `workspace {
      model {
        a = softwareSystem "A"
        b = softwareSystem "B"
        a -> b "calls" {
          url "https://example.com"
          properties {
            "sla" "99.9"
          }
        }
      }
    }`;
    const { first, emitted, second } = roundTrip(dsl);
    expect(emitted).not.toContain("!identifiers");
    expect(second.model.elements["a"].relations[0]).toMatchObject({
      link: "https://example.com",
      properties: { sla: "99.9" },
    });
    expect(withoutLocations(second.model)).toEqual(
      withoutLocations(first.model),
    );
  });

  it("puts a space after a trailing backslash so the string still terminates", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "a",
          label: String.raw`dir\ `.trim(),
          kind: "System",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).toContain(String.raw`a = softwareSystem "dir\ "`);
    const back = parseSource(out, "out.dsl");
    expect(back.parseErrors).toEqual([]);
    expect(back.model.elements["a"].label).toBe(String.raw`dir\ `);
  });

  it("rewrites names that are not identifiers and keeps relations pointing at them", () => {
    const el = (name: string, to?: string) => ({
      name,
      label: name,
      kind: "Container" as const,
      external: false,
      description: "",
      tags: [],
      relations: to ? [{ to, tags: [] }] : [],
    });
    // `a.b` has no parent boundary, so the model is not hierarchical;
    // `a_b` already exists, `A_B` collides case-insensitively too.
    const { model } = buildModel({
      elements: [
        el("a.b", "x y"),
        el("a_b"),
        el("x y", "-z"),
        el("-z"),
        el("A_B_2"),
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const out = emit(model);
    expect(out).not.toContain("!identifiers");
    const declared = declaredIdentifiers(out);
    for (const id of declared) expect(id).toMatch(/^\w[a-zA-Z0-9_-]*$/u);
    // Five containers plus the software system synthesized around them.
    expect(new Set(declared.map((d) => d.toLowerCase())).size).toBe(6);
    const back = parseSource(out, "out.dsl");
    expect(back.parseErrors).toEqual([]);
    expect(back.issues.filter((i) => i.kind === "dangling-relation")).toEqual(
      [],
    );
    expect(Object.keys(back.model.elements)).toHaveLength(5);
  });

  it("stays flat when a nested name does not extend its parent's", () => {
    const { model } = buildModel({
      elements: [
        {
          name: "api",
          label: "API",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [{ to: "ss.db", tags: [] }],
        },
        {
          name: "ss.db",
          label: "DB",
          kind: "Container",
          external: false,
          description: "",
          tags: [],
          relations: [],
        },
      ],
      boundaries: [
        {
          name: "ss",
          label: "SS",
          kind: "System",
          tags: [],
          elementNames: ["api", "ss.db"],
          boundaryNames: [],
        },
      ],
      rootBoundaryNames: ["ss"],
    });
    const out = emit(model);
    expect(out).not.toContain("!identifiers");
    expect(out).toContain('ss_db = container "DB"');
    expect(out).toContain("api -> ss_db");
  });
});

describe("Structurizr generator — fitting the Model into DSL nesting", () => {
  const el = (
    name: string,
    kind: Element["kind"],
    extra: Partial<Element> = {},
  ): Element => ({
    name,
    label: name.toUpperCase(),
    kind,
    external: false,
    description: "",
    tags: [],
    relations: [],
    ...extra,
  });
  const boundary = (
    name: string,
    kind: Boundary["kind"],
    elementNames: string[],
    boundaryNames: string[] = [],
  ): Boundary => ({
    name,
    label: name.toUpperCase(),
    kind,
    tags: [],
    elementNames,
    boundaryNames,
  });
  const codes = (r: ReturnType<typeof generate>) =>
    Object.fromEntries((r.issues ?? []).map((i) => [i.code, i.subjects]));

  it("moves people and systems out of a system boundary", () => {
    const { model } = buildModel({
      elements: [
        el("staff", "Person"),
        el("legacy", "System"),
        el("api", "Container"),
      ],
      boundaries: [boundary("shop", "System", ["staff", "legacy", "api"])],
      rootBoundaryNames: ["shop"],
    });
    const result = generate(model);
    const out = result.files[0].content;
    expect(out).toMatch(
      /shop = softwareSystem "SHOP" \{\n\s+api = container "API"\n\s+\}\n\s+staff = person/u,
    );
    expect(codes(result)).toEqual({ "elements-moved": ["staff", "legacy"] });
  });

  it("flattens a nested system boundary into a group", () => {
    const { model } = buildModel({
      elements: [el("n1", "Container")],
      boundaries: [
        boundary("outer", "System", [], ["inner"]),
        boundary("inner", "System", ["n1"]),
      ],
      rootBoundaryNames: ["outer"],
    });
    const out = emit(model);
    expect(out).toMatch(
      /outer = softwareSystem "OUTER" \{\n\s+group "INNER" \{\n\s+n1 = container/u,
    );
  });

  it("joins the groups of nested flattened boundaries with a slash", () => {
    const { model } = buildModel({
      elements: [el("s", "System")],
      boundaries: [
        boundary("ent", "Enterprise", [], ["sub"]),
        boundary("sub", "Enterprise", ["s"]),
      ],
      rootBoundaryNames: ["ent"],
    });
    expect(emit(model)).toContain('group "ENT/SUB" {');
  });

  it("synthesizes a software system and a container for root-level components", () => {
    const { model } = buildModel({
      elements: [el("c1", "Component"), el("c2", "ComponentDb")],
      boundaries: [boundary("cb", "Container", ["c1"])],
      rootBoundaryNames: ["cb"],
      workspace: { name: "Shop" },
    });
    const result = generate(model);
    const out = result.files[0].content;
    expect(out).toContain('softwareSystem = softwareSystem "Shop" {');
    expect(out).toContain('cb = container "CB" {');
    expect(out).toContain('container = container "Container" {');
    expect(codes(result)).toEqual({
      "elements-moved": ["cb"],
      "scopes-synthesized": ["softwareSystem", "container"],
    });
  });

  it("picks synthesized names that do not collide with model names", () => {
    const { model } = buildModel({
      elements: [el("softwareSystem", "Person"), el("api", "Container")],
      boundaries: [],
      rootBoundaryNames: [],
    });
    expect(emit(model)).toContain(
      'softwareSystem2 = softwareSystem "Software System" {',
    );
  });

  it("renames members whose names collide within a scope", () => {
    const { model } = buildModel({
      elements: [
        el("a", "Person", { label: "Name" }),
        el("b", "System", { label: "Name" }),
        el("c", "System", { label: "Name" }),
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const result = generate(model);
    const out = result.files[0].content;
    expect(out).toContain('b = softwareSystem "Name (2)"');
    expect(out).toContain('c = softwareSystem "Name (3)"');
    expect(codes(result)).toEqual({ "labels-renamed": ["b", "c"] });
  });

  it("drops dangling and repeated relations", () => {
    const { model } = buildModel({
      elements: [
        el("a", "Person", {
          relations: [
            { to: "b", description: "Uses", tags: [] },
            { to: "b", description: "Uses", technology: "HTTP", tags: [] },
            { to: "b", description: "Reads", tags: [] },
          ],
        }),
        el("b", "System"),
      ],
      boundaries: [],
      rootBoundaryNames: [],
    });
    const dangling = {
      ...model,
      elements: {
        ...model.elements,
        b: { ...model.elements.b, relations: [{ to: "ghost", tags: [] }] },
      },
    };
    const result = generate(dangling);
    const out = result.files[0].content;
    expect(out).toContain('a -> b "Uses"');
    expect(out).toContain('a -> b "Reads"');
    expect(out).not.toContain("HTTP");
    expect(out).not.toContain("ghost");
    expect(codes(result)).toEqual({
      "relations-dropped": ["a -> b", "b -> ghost"],
    });
  });

  it("does not repeat a group its enclosing element already sits in", () => {
    const { first, emitted, second } = roundTrip(`workspace {
      model {
        group "G" {
          ss = softwareSystem "SS" {
            api = container "API" {
              c = component "C"
            }
          }
        }
      }
    }`);
    expect(emitted.match(/group "G"/gu)).toHaveLength(1);
    expect(withoutLocations(second.model)).toEqual(
      withoutLocations(first.model),
    );
  });

  it("falls back to flat identifiers when an element changes parent", () => {
    const { model } = buildModel({
      elements: [el("ss.staff", "Person"), el("ss.api", "Container")],
      boundaries: [boundary("ss", "System", ["ss.staff", "ss.api"])],
      rootBoundaryNames: ["ss"],
    });
    const out = emit(model);
    expect(out).not.toContain("!identifiers hierarchical");
    expect(out).toContain('ss_staff = person "SS.STAFF"');
  });

  it("reaches a fixed point after the first generate → load pass", () => {
    const { model } = buildModel({
      elements: [
        el("u", "Person", { relations: [{ to: "lonely", tags: [] }] }),
        el("lonely", "Container"),
        el("staff", "Person"),
        el("n1", "Container", { properties: { group: "Own" } }),
        el("c1", "Component"),
      ],
      boundaries: [
        boundary("ent", "Enterprise", [], ["outer"]),
        boundary("outer", "System", ["staff"], ["nested", "cb"]),
        boundary("nested", "System", ["n1"]),
        boundary("cb", "Component", ["c1"]),
      ],
      rootBoundaryNames: ["ent"],
    });
    const once = emit(model);
    const loaded = parseSource(once, "once.dsl");
    expect(loaded.parseErrors).toEqual([]);
    const twice = generate(loaded.model);
    expect(twice.issues).toBeUndefined();
    const reloaded = parseSource(twice.files[0].content, "twice.dsl");
    expect(withoutLocations(reloaded.model)).toEqual(
      withoutLocations(loaded.model),
    );
    expect(emit(reloaded.model)).toBe(twice.files[0].content);
  });
});

describe("Structurizr generator — perspectives with a url", () => {
  const PERSPECTIVE = `perspectives {
        perspective "Sec" {
          description "D"
          value "V"
          url "https://e.com"
        }
        Cost "Cheap"
      }`;
  const PROPERTIES = {
    "perspective.Sec": "D",
    "perspective.Sec.value": "V",
    "perspective.Sec.url": "https://e.com",
    "perspective.Cost": "Cheap",
    "perspective.Cost.value": "",
  };

  it("writes the block form and reads the same back", () => {
    const { emitted, second } = roundTrip(`workspace {
  model {
    s = softwareSystem "S" {
      ${PERSPECTIVE}
    }
  }
}`);
    expect(emitted).toMatch(/perspective Sec \{\s+description "D"/);
    expect(emitted).not.toContain("Sec.url");
    expect(second.model.elements.s.properties).toEqual(PROPERTIES);
  });

  it("an archetype passes the url on, and nothing else", () => {
    const { first } = roundTrip(`workspace {
  model {
    archetypes {
      app = softwareSystem {
        ${PERSPECTIVE}
      }
    }
    s = app "S"
  }
}`);
    expect(first.model.elements.s.properties).toEqual(PROPERTIES);
  });
});

describe("Structurizr — !identifiers", () => {
  it.each(["hierarchical", "Hierarchical", "HIERARCHICAL"])(
    "%s is read whatever its case",
    (scope) => {
      const { model } = parseSource(
        `workspace {
  !identifiers ${scope}
  model {
    s = softwareSystem "S" {
      a = container "A"
    }
    t = softwareSystem "T" {
      a = container "A"
    }
  }
}`,
        "in.dsl",
      );
      expect(Object.keys(model.elements)).toEqual(["s.a", "t.a"]);
    },
  );
});

describe("Structurizr generator — tags with a comma", () => {
  it("names what gets several tags out of one", () => {
    const { issues } = generate(
      makeModel({
        elements: [
          {
            name: "a",
            tags: ["x,y"],
            relations: [{ to: "b", tags: ["p, q"] }],
          },
          { name: "b", tags: ["x", "y"] },
        ],
        boundaries: [
          { name: "s", elementNames: ["a", "b"], tags: ["one,two"] },
        ],
      }),
    );
    expect(issues).toEqual([
      expect.objectContaining({
        code: "tags-split",
        subjects: ["a", "s", "a -> b"],
      }),
    ]);
  });
});

describe("Structurizr generator — groups of one name", () => {
  it("keeps a group inside a system in a group of the same name", () => {
    const { model } = parseSource(
      `workspace {
  model {
    group "Payments" {
      s = softwareSystem "S" {
        group "Payments" {
          a = container "A"
        }
        b = container "B"
      }
    }
  }
}`,
      "in.dsl",
    );
    const { model: again } = parseSource(
      generate(model).files[0].content,
      "out.dsl",
    );
    expect(again.elements.a.properties).toEqual({ group: "Payments" });
    expect(again.elements.b.properties).toBeUndefined();
    expect(again.boundaries.s.properties).toEqual({ group: "Payments" });
  });
});

describe("Structurizr generator — boundaries in boundaries", () => {
  const nested = (outer: string, inner: string) =>
    makeModel({
      elements: [{ name: "a", kind: "System" }],
      boundaries: [
        {
          name: "o",
          label: outer,
          kind: "Enterprise",
          boundaryNames: ["i"],
        },
        { name: "i", label: inner, kind: "Enterprise", elementNames: ["a"] },
      ],
      rootBoundaryNames: ["o"],
    });

  it.each([
    ["Sales", "Orders", "/"],
    ["Sales/EU", "Orders", "|"],
    ["a/b|c", "d>e~f", "//"],
  ])("declares the separator of %s and %s", (outer, inner, separator) => {
    const text = generate(nested(outer, inner)).files[0].content;
    expect(text).toContain(`"structurizr.groupSeparator" "${separator}"`);
    const { model, parseErrors } = parseSource(text, "out.dsl");
    expect(parseErrors).toEqual([]);
    expect(model.elements.a.properties).toEqual({
      group: `${outer}${separator}${inner}`,
    });
    expect(model.workspace).toBeUndefined();
  });

  it("declares none for groups that are not nested", () => {
    const model = makeModel({
      elements: [{ name: "a", kind: "System", properties: { group: "x/y" } }],
    });
    expect(generate(model).files[0].content).not.toContain("groupSeparator");
  });
});

describe("Structurizr generator — texts the DSL has no spelling for", () => {
  const written = (over: Partial<Element>) => {
    const { files, issues } = generate(
      makeModel({ elements: [{ name: "a", label: "A", ...over }] }),
    );
    const { model, parseErrors } = parseSource(files[0].content, "out.dsl");
    expect(parseErrors).toEqual([]);
    return {
      element: model.elements.a,
      changed: issues?.find((i) => i.code === "texts-changed")?.subjects ?? [],
    };
  };

  it.each<[string, Partial<Element>, Partial<Element>]>([
    ["a lone arrow", { label: "->" }, { label: "-> " }],
    ["a lone brace", { label: "{" }, { label: "{ " }],
    ["an empty label", { label: " " }, { label: "a" }],
    ["a backslash and n", { label: String.raw`C:\new` }, { label: "C:\new" }],
    ["a backslash at the end", { label: "C:\\" }, { label: String.raw`C:\ ` }],
    ["a relative url", { link: "docs/a.md" }, { link: undefined }],
    [
      "names that start a comment or end a block",
      { properties: { "}": "x", "/*": "y", "!include": "z" } },
      { properties: { " }": "x", " /*": "y", " !include": "z" } },
    ],
    [
      "an empty property",
      { properties: { k: "", l: "v" } },
      { properties: { l: "v" } },
    ],
    [
      "a perspective",
      {
        properties: {
          "perspective.p": "=",
          "perspective.p.value": "v",
          "perspective.p.url": "docs",
        },
      },
      { properties: { "perspective.p": "= ", "perspective.p.value": "v" } },
    ],
  ])("writes the nearest one and says so: %s", (_, over, expected) => {
    const { element, changed } = written(over);
    expect(element).toMatchObject(expected);
    expect(changed).toEqual(["a"]);
  });

  it.each<[string, Partial<Element>]>([
    ["paths", { label: String.raw`\\host\dir`, description: String.raw`a\"b` }],
    ["tags, which are trimmed", { tags: [String.raw`C:\ `.trim()] }],
    ["a group, which is trimmed", { properties: { group: "->" } }],
    ["a brace in the body", { description: "{", technology: "->" }],
    ["urls", { link: "https://u@[::1]:80/a b?{x}" }],
    ["a url into the workspace", { link: "{workspace}/diagrams#x" }],
  ])("keeps %s", (_, over) => {
    const { element, changed } = written(over);
    expect(element).toMatchObject(over);
    expect(changed).toEqual([]);
  });

  it("names a relation and the workspace", () => {
    const model = makeModel({
      elements: [
        { name: "a", relations: [{ to: "b", technology: "{" }] },
        { name: "b" },
      ],
    });
    const { issues } = generate({ ...model, workspace: { name: "=" } });
    const issue = issues?.find((i) => i.code === "texts-changed");
    expect(issue?.subjects).toEqual(["a -> b", "workspace"]);
    expect(issue?.message).toContain("a -> b (");
  });

  it.each(["http://a:b/", "http://[1.2.3.4]/", "http://a b/", "ws://a", "x"])(
    "leaves out %s, which Structurizr refuses",
    (link) => {
      expect(written({ link }).element.link).toBeUndefined();
    },
  );
});
