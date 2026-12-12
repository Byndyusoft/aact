import { describe, expect, it } from "vitest";

import { inferKindFromTechnology } from "../../../src/formats/_shared/kindHeuristics";
import { parseSource } from "../../../src/formats/structurizr/parser";

describe("inferKindFromTechnology", () => {
  it("matches technology by whole word, not substring", () => {
    expect(inferKindFromTechnology("Java/JDBC")).toBe("Container");
    expect(inferKindFromTechnology("Spring Boot, JDBC")).toBe("Container");
    expect(inferKindFromTechnology("Kotlin (sqsclient)")).toBe("Container");
    expect(inferKindFromTechnology("Oracle DB")).toBe("ContainerDb");
    expect(inferKindFromTechnology("PostgreSQL 15")).toBe("ContainerDb");
    expect(inferKindFromTechnology("Amazon DynamoDB")).toBe("ContainerDb");
    expect(inferKindFromTechnology("Microsoft SQL Server")).toBe("ContainerDb");
    expect(inferKindFromTechnology("Apache Kafka")).toBe("ContainerQueue");
    expect(inferKindFromTechnology("Azure Service Bus")).toBe("ContainerQueue");
  });

  it("marks Database / Queue / Message Bus tags regardless of technology", () => {
    expect(inferKindFromTechnology("Java", "Store", ["Database"])).toBe(
      "ContainerDb",
    );
    expect(inferKindFromTechnology(undefined, "Bus", [" message bus "])).toBe(
      "ContainerQueue",
    );
    expect(inferKindFromTechnology(undefined, "Q", ["Queue"])).toBe(
      "ContainerQueue",
    );
    expect(inferKindFromTechnology(undefined, "X", ["Databases"])).toBe(
      "Container",
    );
  });

  it("an explicit tag wins over the technology", () => {
    expect(inferKindFromTechnology("Kafka", "Events", ["Database"])).toBe(
      "ContainerDb",
    );
  });

  it("keeps the name-suffix fallback", () => {
    expect(inferKindFromTechnology(undefined, "Orders DB")).toBe("ContainerDb");
    expect(inferKindFromTechnology(undefined, "events-queue")).toBe(
      "ContainerQueue",
    );
  });
});

describe("Structurizr DSL — database / queue tags", () => {
  const kinds = (src: string): Record<string, string> =>
    Object.fromEntries(
      Object.entries(parseSource(src, "w.dsl").model.elements).map(([k, v]) => [
        k,
        v.kind,
      ]),
    );

  it("reads tags from the header, the body, and a reopened body", () => {
    expect(
      kinds(`workspace {
  model {
    s = softwareSystem "S" {
      jdbc = container "Api" "" "Java/JDBC"
      db = container "Store" "" "" "Database"
      bus = container "Bus" {
        tags "Message Bus"
      }
      later = container "Later"
    }
    later {
      tags "Database"
    }
  }
}`),
    ).toEqual({
      jdbc: "Container",
      db: "ContainerDb",
      bus: "ContainerQueue",
      later: "ContainerDb",
    });
  });
});
