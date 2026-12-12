import {
  DEFAULT_ACL_NAME_PATTERNS,
  DEFAULT_RELAY_NAME_PATTERNS,
  DEFAULT_REPO_NAME_PATTERNS,
  matchesAnyName,
} from "../../../src/rules/lib/namingPatterns";

describe("matchesAnyName — smart case", () => {
  it("a lowercase pattern matches in any case", () => {
    expect(matchesAnyName("User_Repo", ["*_repo"])).toBe(true);
  });

  it("a pattern with a capital matches case-sensitively", () => {
    expect(matchesAnyName("OrderStore", ["*Store"])).toBe(true);
    expect(matchesAnyName("restore", ["*Store"])).toBe(false);
  });
});

describe("default repo patterns need a word boundary", () => {
  it.each([
    "orders_repo",
    "orders-repository",
    "ordersRepo",
    "OrderStore",
    "order_store",
    "order-store",
    "UserDAO",
    "userDao",
    "Orders_Storage",
  ])("%s is a repo", (name) => {
    expect(matchesAnyName(name, DEFAULT_REPO_NAME_PATTERNS)).toBe(true);
  });

  it.each(["restore", "datastore", "store", "orders", "repository_sync"])(
    "%s is not a repo",
    (name) => {
      expect(matchesAnyName(name, DEFAULT_REPO_NAME_PATTERNS)).toBe(false);
    },
  );
});

describe("default ACL patterns", () => {
  it.each(["pay_adapter", "pay-connector", "StripeWrapper", "crmIntegration"])(
    "%s is an ACL",
    (name) => {
      expect(matchesAnyName(name, DEFAULT_ACL_NAME_PATTERNS)).toBe(true);
    },
  );

  it.each(["web_client", "mobile-client", "DesktopClient", "readapter"])(
    "%s is not an ACL",
    (name) => {
      expect(matchesAnyName(name, DEFAULT_ACL_NAME_PATTERNS)).toBe(false);
    },
  );
});

describe("default relay patterns", () => {
  it.each(["outbox_relay", "outbox-relay", "OutboxRelay"])(
    "%s is a relay",
    (name) => {
      expect(matchesAnyName(name, DEFAULT_RELAY_NAME_PATTERNS)).toBe(true);
    },
  );

  it("a word ending in relay is not", () => {
    expect(matchesAnyName("outboxrelay", DEFAULT_RELAY_NAME_PATTERNS)).toBe(
      false,
    );
  });
});
