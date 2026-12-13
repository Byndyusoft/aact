import type { Model } from "../../src";
import {
  allElements,
  crudRule,
  dbPerServiceRule,
  isDatabaseElement,
} from "../../src";
import {
  hasLink,
  hasMode,
  loadExample,
  required,
  withExtraLink,
  withLinks,
} from "./model";

let shop: Model;
beforeAll(async () => {
  shop = await loadExample("orders.puml");
});

// These are decisions made by this shop, not universal definitions of the patterns.
describe("CQRS", () => {
  function violations(model: Model) {
    const errors: string[] = [];
    if (!hasLink(model, "order_placed", "history_indexer", "async")) {
      errors.push("history_indexer must receive OrderPlaced");
    }
    for (const [source, target, mode] of [
      ["order_commands", "orders_repo", "rw"],
      ["order_queries", "history_repo", "ro"],
      ["history_indexer", "history_repo", "rw"],
    ] as const) {
      // Only storage links belong to this check. Publishing is checked below.
      const storageLinks = required(model, source).relations.filter((r) => {
        const destination = required(model, r.to);
        return (
          destination.tags.includes("repo") || isDatabaseElement(destination)
        );
      });
      if (
        storageLinks.length === 0 ||
        storageLinks.some((r) => r.to !== target || !hasMode(r, mode))
      ) {
        errors.push(`${source} must use only ${target} (${mode})`);
      }
    }
    return errors;
  }

  it("keeps queries on the read model and updates it through the indexer", () => {
    expect(violations(shop)).toEqual([]);
  });

  it("rejects a fallback read from the write side", () => {
    const fallback = withExtraLink(shop, "order_queries", "orders_repo", "ro");
    expect(violations(fallback)).toEqual([
      "order_queries must use only history_repo (ro)",
    ]);
  });

  it("does not mistake event publication for access to a second store", () => {
    const publisher = withExtraLink(
      shop,
      "order_commands",
      "order_placed",
      "async",
    );
    expect(violations(publisher)).toEqual([]);
  });

  it("rejects ambiguous read access and a missing projection writer", () => {
    const ambiguous = withLinks(shop, "order_queries", [
      { to: "history_repo", tags: ["ro", "rw"] },
    ]);
    expect(violations(ambiguous)).toEqual([
      "order_queries must use only history_repo (ro)",
    ]);
    expect(violations(withLinks(shop, "history_indexer", []))).toEqual([
      "history_indexer must use only history_repo (rw)",
    ]);
  });
});

describe("Transactional Outbox", () => {
  function violations(model: Model) {
    const errors: string[] = [];
    for (const source of ["orders_repo", "orders_relay"]) {
      if (!hasLink(model, source, "orders_db"))
        errors.push(`${source} must access orders_db`);
    }
    if (!hasLink(model, "orders_relay", "order_placed", "async")) {
      errors.push("missing asynchronous relay publication");
    }
    for (const source of allElements(model)) {
      if (
        source.name !== "orders_relay" &&
        source.relations.some((r) => r.to === "order_placed")
      ) {
        errors.push(`${source.name} bypasses the relay`);
      }
    }
    return errors;
  }

  it("publishes OrderPlaced through the relay attached to the orders database", () => {
    expect(crudRule.check(shop)).toEqual([]);
    expect(dbPerServiceRule.check(shop)).toEqual([]);
    expect(violations(shop)).toEqual([]);
  });

  it("catches an extra publisher even when the relay is still present", () => {
    const dualWrite = withExtraLink(
      shop,
      "order_commands",
      "order_placed",
      "async",
    );
    // The two database rules still pass: neither checks who publishes.
    expect(crudRule.check(dualWrite)).toEqual([]);
    expect(dbPerServiceRule.check(dualWrite)).toEqual([]);
    expect(violations(dualWrite)).toEqual([
      "order_commands bypasses the relay",
    ]);
  });

  it("does not pass when the relay loses its database connection or stops publishing", () => {
    expect(violations(withLinks(shop, "orders_relay", []))).toEqual([
      "orders_relay must access orders_db",
      "missing asynchronous relay publication",
    ]);
  });
});

describe("Choreography", () => {
  function violations(model: Model) {
    const errors: string[] = [];
    for (const consumer of ["warehouse", "confirmation"]) {
      if (!hasLink(model, "order_placed", consumer, "async")) {
        errors.push(`${consumer} must receive OrderPlaced`);
      }
    }
    if (
      hasLink(model, "warehouse", "confirmation") ||
      hasLink(model, "confirmation", "warehouse")
    ) {
      errors.push("subscribers must not call each other directly");
    }
    return errors;
  }

  it("lets both consumers react to OrderPlaced independently", () => {
    expect(violations(shop)).toEqual([]);
  });

  it("catches a confirmation that starts depending on the warehouse", () => {
    expect(
      violations(withExtraLink(shop, "confirmation", "warehouse")),
    ).toEqual(["subscribers must not call each other directly"]);
  });

  it("does not treat a contradictory mode as asynchronous delivery", () => {
    const links = required(shop, "order_placed").relations.map((r) =>
      r.to === "confirmation" ? { ...r, tags: ["sync", "async"] } : r,
    );
    expect(violations(withLinks(shop, "order_placed", links))).toEqual([
      "confirmation must receive OrderPlaced",
    ]);
  });

  it("requires both subscriptions even if no direct calls exist", () => {
    const remaining = required(shop, "order_placed").relations.filter(
      (r) => r.to !== "warehouse",
    );
    expect(violations(withLinks(shop, "order_placed", remaining))).toEqual([
      "warehouse must receive OrderPlaced",
    ]);
  });
});

describe("Dead Letter Queue", () => {
  function hasDeadLetterRoute(model: Model) {
    return required(model, "warehouse").relations.some((r) => {
      const target = required(model, r.to);
      return (
        r.to !== "order_placed" &&
        hasMode(r, "async") &&
        target.kind === "ContainerQueue" &&
        target.tags.includes("dlq")
      );
    });
  }

  it("gives the warehouse a separate failure destination", () => {
    expect(hasDeadLetterRoute(shop)).toBe(true);
  });

  it("does not accept the original topic as a failure destination", () => {
    const misrouted = withLinks(shop, "warehouse", [
      { to: "order_placed", tags: ["async"] },
    ]);
    expect(hasDeadLetterRoute(misrouted)).toBe(false);
  });

  it("rejects a missing route or a link without an asynchronous mode", () => {
    expect(hasDeadLetterRoute(withLinks(shop, "warehouse", []))).toBe(false);
    expect(
      hasDeadLetterRoute(
        withLinks(shop, "warehouse", [{ to: "warehouse_dlq", tags: [] }]),
      ),
    ).toBe(false);
  });
});
