import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "test.dsl");

describe("Structurizr parser — identifier re-registration", () => {
  it("emits a duplicate-identifier issue when the same id maps to two elements", () => {
    const src = `workspace {
      model {
        a = container "First"
        a = container "Second"
      }
    }`;
    const { issues } = parse(src);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "duplicate-identifier",
          identifier: "a",
        }),
      ]),
    );
  });

  it("does not flag the same identifier reused for the same element (idempotent)", () => {
    // Reopen with the same id is NOT a collision — the parser treats
    // `bank { ... }` as adding to the prior `bank` registration, and
    // identifierMap.get(lookupKey) returns the same value, so no issue.
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
        bank {
          description "Reopened"
        }
      }
    }`;
    const { issues } = parse(src);
    expect(issues.filter((i) => i.kind === "duplicate-identifier")).toEqual([]);
  });

  it("case-insensitive collision is detected (BANK vs bank)", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "First"
        BANK = softwareSystem "Second"
      }
    }`;
    const { issues } = parse(src);
    expect(issues.some((i) => i.kind === "duplicate-identifier")).toBe(true);
  });

  it("flat identifier scope rejects duplicate nested ids", () => {
    const src = `workspace {
      model {
        s1 = softwareSystem "S1" {
          api = container "API"
        }
        s2 = softwareSystem "S2" {
          api = container "API"
        }
      }
    }`;
    const { issues } = parse(src);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "duplicate-identifier",
          identifier: "api",
        }),
      ]),
    );
  });

  it("hierarchical identifier scope permits duplicate local ids under different parents", () => {
    const src = `workspace {
      model {
        !identifiers hierarchical
        s1 = softwareSystem "S1" {
          api = container "API"
        }
        s2 = softwareSystem "S2" {
          api = container "API"
        }
        s1.api -> s2.api "Calls"
      }
    }`;
    const { issues, model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(issues.filter((i) => i.kind === "duplicate-identifier")).toEqual([]);
    expect(model.elements["s1.api"]?.relations).toEqual([
      expect.objectContaining({ to: "s2.api", description: "Calls" }),
    ]);
  });
});

const duplicates = (issues: readonly { readonly kind: string }[]) =>
  issues.filter((i) => i.kind.startsWith("duplicate"));

describe("Structurizr parser — elements without an identifier", () => {
  it("keeps same-named ones of different parents apart", () => {
    const { issues, model } = parse(`workspace {
      model {
        shop = softwareSystem "Shop" {
          api = container "API" {
            component "Repository"
          }
          container "Database"
        }
        billing = softwareSystem "Billing" {
          worker = container "Worker" {
            component "Repository"
          }
          container "Database" "Invoices"
        }
      }
    }`);
    expect(duplicates(issues)).toEqual([]);
    expect(model.boundaries.shop?.elementNames).toEqual(["Database"]);
    expect(model.boundaries.billing?.elementNames).toEqual([
      "billing.Database",
    ]);
    expect(model.elements["billing.Database"]).toMatchObject({
      label: "Database",
      description: "Invoices",
    });
    expect(model.boundaries.api?.elementNames).toEqual(["Repository"]);
    expect(model.boundaries.worker?.elementNames).toEqual([
      "worker.Repository",
    ]);
  });

  it("gives way to an identifier, wherever that is declared", () => {
    const { issues, model } = parse(`workspace {
      model {
        softwareSystem "api"
        api = softwareSystem "Orders"
        web = softwareSystem "Web" {
          container "orders"
        }
        orders = softwareSystem "Order store"
        web -> api "Uses"
        web -> orders "Stores"
      }
    }`);
    expect(duplicates(issues)).toEqual([]);
    expect(model.elements.api?.label).toBe("Orders");
    expect(model.elements["api (softwareSystem)"]?.label).toBe("api");
    expect(model.boundaries.web?.relations?.map((r) => r.to)).toEqual([
      "api",
      "orders",
    ]);
    expect(model.elements.orders?.label).toBe("Order store");
    expect(model.boundaries.web?.elementNames).toEqual(["web.orders"]);
  });

  it("keeps the display name when an identifier differs in case only", () => {
    const { issues, model } = parse(`workspace {
      model {
        softwareSystem "API" {
          api = container "Backend"
        }
        web = softwareSystem "Web"
        web -> api
      }
    }`);
    expect(duplicates(issues)).toEqual([]);
    expect(model.boundaries.API?.elementNames).toEqual(["api"]);
    expect(model.elements.web?.relations[0]?.to).toBe("api");
  });

  it("knows identifiers of reopened, selected and grouped elements", () => {
    const { issues, model } = parse(`workspace {
      !identifiers hierarchical
      model {
        shop = softwareSystem "Shop" {
          group "Data" {
            container "db"
          }
        }
        shop {
          db = container "Orders"
        }
        web = softwareSystem "Web"
        alias = !element web {
          db = container "Cache"
        }
        softwareSystem "alias"
        web -> shop.db
      }
    }`);
    expect(duplicates(issues)).toEqual([]);
    expect(model.boundaries.shop?.elementNames).toEqual([
      "shop.db (container)",
      "shop.db",
    ]);
    expect(model.elements["shop.db"]?.label).toBe("Orders");
    expect(model.elements["alias (softwareSystem)"]?.label).toBe("alias");
    expect(model.boundaries.web?.relations?.[0]?.to).toBe("shop.db");
  });

  it("still reports a second one in the same parent", () => {
    const { issues } = parse(`workspace {
      model {
        shop = softwareSystem "Shop" {
          container "Database"
          container "Database"
        }
      }
    }`);
    expect(issues).toContainEqual({
      kind: "duplicate-identifier",
      identifier: "Database",
    });
  });
});
