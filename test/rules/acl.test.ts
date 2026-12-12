import { fc, test } from "@fast-check/vitest";
import consola from "consola";

import { plantumlSyntax } from "../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../src/formats/structurizr/syntax";
import { aclRule } from "../../src/rules";
import { applyEdits } from "../../src/rules/lib/applyEdits";
import { loadPumlString } from "../helpers/loadPumlString";
import type { ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const nameArb = fc
  .string({ minLength: 2, maxLength: 8 })
  .filter((s) => /^[a-z][a-z0-9_]*$/.test(s));

const extSystem: ElementSpec = {
  name: "ext_system",
  label: "External System",
  kind: "System",
  external: true,
};

describe("aclRule.check", () => {
  it("returns no violations when acl-tagged container depends on external", () => {
    const model = makeModel({
      elements: [
        { name: "my_acl", tags: ["acl"], relations: [{ to: "ext_system" }] },
        extSystem,
      ],
    });
    expect(aclRule.check(model)).toHaveLength(0);
  });

  it("returns violation when non-acl container depends on external", () => {
    const model = makeModel({
      elements: [
        { name: "my_service", relations: [{ to: "ext_system" }] },
        extSystem,
      ],
    });
    const v = aclRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].target).toBe("my_service");
    expect(v[0].message).toContain("ext_system");
  });

  it("returns no violations when no external dependencies", () => {
    const model = makeModel({
      elements: [{ name: "a", relations: [{ to: "b" }] }, { name: "b" }],
    });
    expect(aclRule.check(model)).toHaveLength(0);
  });

  it("includes all external systems in violation message", () => {
    const model = makeModel({
      elements: [
        { name: "svc", relations: [{ to: "ext1" }, { to: "ext2" }] },
        { name: "ext1", kind: "System", external: true },
        { name: "ext2", kind: "System", external: true },
      ],
    });
    const v = aclRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].message).toContain("ext1");
    expect(v[0].message).toContain("ext2");
    expect(v[0].message).toMatch(/systems/);
  });

  it("respects custom tag option", () => {
    const model = makeModel({
      elements: [
        {
          name: "anti_corruption",
          tags: ["custom-acl"],
          relations: [{ to: "ext" }],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    expect(aclRule.check(model, { tag: "custom-acl" })).toHaveLength(0);
  });

  test.prop([nameArb])(
    "property: container with 'acl' tag never fires violation",
    () => {
      const model = makeModel({
        elements: [
          { name: "svc", tags: ["acl"], relations: [{ to: "e" }] },
          { name: "e", kind: "System", external: true },
        ],
      });
      expect(aclRule.check(model)).toHaveLength(0);
    },
  );
});

// PUML fixtures load through the real chevrotain parser so rule.fix
// emits edits with position-accurate `SourceLocation`s. `applyEdits()`
// slices the same source on those offsets — what we assert on is the
// post-fix PUML, exactly what `aact check --fix` writes to disk.
const STDLIB =
  "!include https://raw.githubusercontent.com/plantuml-stdlib/C4-PlantUML/master/C4_Container.puml";

const pumlFix = async (
  puml: string,
  violationElement: string,
  options?: { tag?: string },
) => {
  const { model, source } = await loadPumlString(puml);
  const fixes = aclRule.fix!({
    model,
    violations: [
      { target: violationElement, targetKind: "element" as const, message: "" },
    ],
    syntax: plantumlSyntax,
    options,
  });
  const edits = fixes.flatMap((f) => f.edits);
  const { content } = applyEdits(source, edits);
  return { fixes, edits, content };
};

describe("aclRule.fix (plantuml syntax)", () => {
  const singleExternalPuml = [
    "@startuml",
    STDLIB,
    'Container(my_service, "My Service")',
    'System_Ext(ext_system, "External System")',
    'Rel(my_service, ext_system, "")',
    "@enduml",
  ].join("\n");

  it("returns empty for empty violations", async () => {
    const { model } = await loadPumlString(singleExternalPuml);
    expect(
      aclRule.fix!({
        model,
        violations: [],
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });

  it("rewrites the source so `my_service` reaches `ext_system` only through `ext_system_acl`", async () => {
    const { fixes, content } = await pumlFix(singleExternalPuml, "my_service");

    expect(fixes).toHaveLength(1);
    expect(fixes[0].ruleId).toBe("acl");
    expect(content).toContain(
      'Container(ext_system_acl, "External System ACL", $tags="acl")',
    );
    expect(content).toContain("Rel(my_service, ext_system_acl");
    expect(content).toContain("Rel(ext_system_acl, ext_system");
    expect(content).not.toContain('Rel(my_service, ext_system, "")');
  });

  it("uses the custom tag from options when rewriting", async () => {
    const { content } = await pumlFix(singleExternalPuml, "my_service", {
      tag: "gateway",
    });
    expect(content).toContain('$tags="gateway"');
  });

  it("redirects every external relation, not just the first one", async () => {
    const twoExternals = [
      "@startuml",
      STDLIB,
      'Container(my_service, "My Service")',
      'System_Ext(ext_system, "External System")',
      'System_Ext(ext_payments, "Payments")',
      'Rel(my_service, ext_system, "")',
      'Rel(my_service, ext_payments, "")',
      "@enduml",
    ].join("\n");

    const { content } = await pumlFix(twoExternals, "my_service");
    // One ACL per external system, never one ACL in front of both.
    expect(content).toContain("Rel(ext_system_acl, ext_system");
    expect(content).toContain("Rel(ext_payments_acl, ext_payments");
    expect(content).not.toContain("my_service_acl");
    for (const acl of ["ext_system_acl", "ext_payments_acl"]) {
      const hops = content
        .split("\n")
        .filter((l) => l.startsWith(`Rel(my_service, ${acl}`));
      expect(hops).toHaveLength(1);
    }
  });

  it("skips with warning when a non-ACL element already has the ACL's name", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const collision = [
      "@startuml",
      STDLIB,
      'Container(my_service, "My Service")',
      'Container(ext_system_acl, "Not an ACL")',
      'System_Ext(ext_system, "External System")',
      'Rel(my_service, ext_system, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(collision, "my_service");
    expect(fixes).toHaveLength(0);
    expect(warn).toHaveBeenCalledOnce();
    const msg = String(warn.mock.calls[0][0]);
    expect(msg).toContain("fix acl");
    expect(msg).toContain("skipping ext_system");
    expect(msg).toContain("ext_system_acl");
  });

  it("targets the violation's element by name when multiple services exist", async () => {
    // Stryker mutated `c.name === violation.target` to `true` — that
    // mutation would wrap the wrong container. Pin: when `beta` is the
    // violation, only `beta`'s relations get rerouted.
    const twoServices = [
      "@startuml",
      STDLIB,
      'Container(alpha, "Alpha")',
      'Container(beta, "Beta")',
      'System_Ext(ext_system, "External System")',
      'Rel(alpha, ext_system, "")',
      'Rel(beta, ext_system, "")',
      "@enduml",
    ].join("\n");

    const { fixes, content } = await pumlFix(twoServices, "beta");
    expect(fixes).toHaveLength(1);
    expect(fixes[0].description).toContain("beta");
    expect(fixes[0].description).not.toContain("alpha");
    expect(content).toContain("Rel(beta, ext_system_acl");
    expect(content).toContain("Rel(ext_system_acl, ext_system");
    // alpha's edge stays untouched
    expect(content).toContain('Rel(alpha, ext_system, "")');
  });

  it("silently skips a violation that names a non-existent element", async () => {
    const { model } = await loadPumlString(singleExternalPuml);
    const result = aclRule.fix!({
      model,
      violations: [
        { target: "ghost", targetKind: "element" as const, message: "" },
      ],
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(result).toHaveLength(0);
  });

  it("returns no fix when the violation's element has no external relations", async () => {
    const noExternal = [
      "@startuml",
      STDLIB,
      'Container(my_service, "My Service")',
      'ContainerDb(orders_db, "DB")',
      'Rel(my_service, orders_db, "")',
      "@enduml",
    ].join("\n");
    const { fixes } = await pumlFix(noExternal, "my_service");
    expect(fixes).toHaveLength(0);
  });

  it("uses camelCase suffix when the existing names are camelCase", async () => {
    const camel = [
      "@startuml",
      STDLIB,
      'Container(myService, "My Service")',
      'System_Ext(extPayments, "External Payments")',
      'Rel(myService, extPayments, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(camel, "myService");
    expect(content).toContain("Container(extPaymentsAcl,");
  });

  // kebab-case identifiers (`my-service`) are not accepted by C4-PUML
  // stdlib macros — the parser treats `-` as expression operator. The
  // naming-convention detector itself supports kebab (see namingUtils
  // tests + structurizr-side fixtures); we don't pin it here because
  // there's no PUML source that would actually round-trip such names.

  it("never throws, always returns FixResult[] for an arbitrary identifier", async () => {
    const puml = [
      "@startuml",
      STDLIB,
      'Container(svc, "S")',
      'System_Ext(ext, "E")',
      'Rel(svc, ext, "")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(puml);
    const violations = aclRule.check(model);
    const result = aclRule.fix!({
      model,
      violations,
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(Array.isArray(result)).toBe(true);
  });

  it("inserts the ACL block at the position immediately after the offending Container line", async () => {
    // Anchor semantics: `insert-after element.sourceLocation` must
    // land between the original Container line and whatever comes
    // next. Pin: no whitespace surprises, the new declarations land
    // on their own lines right after `my_service`.
    const puml = [
      "@startuml",
      STDLIB,
      'Container(my_service, "My Service")',
      'System_Ext(ext_system, "External System")',
      'Rel(my_service, ext_system, "")',
      "@enduml",
    ].join("\n");
    const { content } = await pumlFix(puml, "my_service");
    const lines = content.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("Container(my_service,"));
    expect(idx).toBeGreaterThan(-1);
    expect(lines[idx + 1]).toMatch(/^Container\(ext_system_acl,/);
    expect(lines[idx + 2]).toMatch(/^Rel\(my_service, ext_system_acl/);
  });

  it("is deterministic — same input twice produces identical edits", async () => {
    const { model } = await loadPumlString(singleExternalPuml);
    const violations = aclRule.check(model);
    const first = aclRule.fix!({
      model,
      violations,
      syntax: plantumlSyntax,
      options: undefined,
    });
    const second = aclRule.fix!({
      model,
      violations,
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(first).toEqual(second);
  });
});

describe("aclRule.fix (structurizr syntax)", () => {
  // Smaller surface — Structurizr DSL `fix` exists for users who set
  // `source.writePath` to their `workspace.dsl`. We verify that the
  // FormatSyntax helper produces DSL-shaped content (the actual position
  // splicing is identical to PUML — covered above).
  it("emits FormatSyntax-shaped content for structurizr DSL", () => {
    // Range-based fix path is covered end-to-end via PUML above; here
    // we just pin the structurizrDslSyntax shape, since rules pass
    // through this helper to build the `content` string regardless of
    // which loader populated the SourceLocation ranges.
    const decl = structurizrDslSyntax.containerDecl({
      name: "my_service_acl",
      label: "My Service ACL",
      kind: "Container",
      external: false,
      description: "",
      tags: ["acl"],
      relations: [],
    });
    expect(decl).toContain('my_service_acl = container "My Service ACL"');
    expect(decl).toContain('tags "acl"');

    const rel = structurizrDslSyntax.relationDecl(
      "my_service_acl",
      "ext_system",
    );
    expect(rel).toBe("my_service_acl -> ext_system");
  });
});

describe("aclRule — whose calls need an ACL", () => {
  it("a Person using an external system is a user, not an integration", () => {
    const model = makeModel({
      elements: [
        { name: "user", kind: "Person", relations: [{ to: "ext_system" }] },
        extSystem,
      ],
    });
    expect(aclRule.check(model)).toHaveLength(0);
  });

  it("external → external edges are outside our architecture", () => {
    const model = makeModel({
      elements: [
        {
          name: "bank",
          kind: "System",
          external: true,
          relations: [{ to: "ext_system" }],
        },
        extSystem,
      ],
    });
    expect(aclRule.check(model)).toHaveLength(0);
  });

  it("the fix never puts an ACL in front of a Person", async () => {
    const { fixes } = await pumlFix(
      [
        "@startuml",
        STDLIB,
        'Person(user, "User")',
        'System_Ext(ext_system, "External System")',
        'Rel(user, ext_system, "")',
        "@enduml",
      ].join("\n"),
      "user",
    );
    expect(fixes).toEqual([]);
  });

  it("an ACL for a Component is a Component", async () => {
    const { content } = await pumlFix(
      [
        "@startuml",
        STDLIB,
        'Component(svc, "Svc")',
        'System_Ext(ext_system, "External System")',
        'Rel(svc, ext_system, "", $tags="async+http")',
        "@enduml",
      ].join("\n"),
      "svc",
    );
    expect(content).toContain(
      'Component(ext_system_acl, "External System ACL", $tags="acl")',
    );
    expect(content).toContain(
      'Rel(ext_system_acl, ext_system, "", $tags="async+http")',
    );
  });

  it("an ACL for a System is a System", async () => {
    const { content } = await pumlFix(
      [
        "@startuml",
        STDLIB,
        'System(shop, "Shop")',
        'System_Ext(ext_system, "External System")',
        'Rel(shop, ext_system, "")',
        "@enduml",
      ].join("\n"),
      "shop",
    );
    expect(content).toContain(
      'System(ext_system_acl, "External System ACL", $tags="acl")',
    );
  });
});

describe("aclRule.fix — layout of what it writes", () => {
  it("labels the hop with the original label, keeps the macro, matches indentation", async () => {
    const { model, source } = await loadPumlString(
      [
        "@startuml",
        'System_Boundary(b, "B") {',
        '  Container(svc, "Svc")',
        "}",
        'System_Ext(pay, "Pay")',
        'Rel_R(svc, pay, "charges", "HTTPS")',
        "@enduml",
      ].join("\n"),
    );
    const fixes = aclRule.fix!({
      model,
      violations: aclRule.check(model),
      syntax: plantumlSyntax,
      options: undefined,
      readSource: () => source,
    });
    const { content } = applyEdits(
      source,
      fixes.flatMap((f) => f.edits),
    );
    expect(content).toContain(
      '  Container(svc, "Svc")\n  Container(pay_acl, "Pay ACL", $tags="acl")\n  Rel(svc, pay_acl, "charges")\n',
    );
    expect(content).toContain('Rel_R(pay_acl, pay, "charges", "HTTPS")');
  });

  it("names the ACL in the file's camelCase style", async () => {
    const { model } = await loadPumlString(
      [
        "@startuml",
        'Container(orderService, "Orders")',
        'System_Ext(payGateway, "Pay")',
        'Rel(orderService, payGateway, "charges")',
        "@enduml",
      ].join("\n"),
    );
    const fixes = aclRule.fix!({
      model,
      violations: aclRule.check(model),
      syntax: plantumlSyntax,
      options: undefined,
    });
    expect(fixes.flatMap((f) => f.edits)[0]).toMatchObject({
      content: expect.stringContaining("payGatewayAcl"),
    });
  });

  it("adds nothing when no external relation has a source location", () => {
    const model = makeModel({
      elements: [
        { name: "svc", relations: [{ to: "ext" }] },
        { name: "ext", kind: "System", external: true },
      ],
    });
    const withLoc = {
      ...model,
      elements: {
        ...model.elements,
        svc: {
          ...model.elements.svc,
          sourceLocation: {
            file: "f",
            start: { line: 1, col: 1, offset: 0 },
            end: { line: 1, col: 2, offset: 1 },
          },
          relations: [{ to: "ext", tags: [] }],
        },
      },
    };
    expect(
      aclRule.fix!({
        model: withLoc,
        violations: aclRule.check(withLoc),
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });
});

describe("aclRule.fix — one ACL per external system", () => {
  /** Fix every violation, apply, reload: the rewritten text and its edges. */
  const fixAll = async (lines: readonly string[]) => {
    const { model, source } = await loadPumlString(
      ["@startuml", ...lines, "@enduml"].join("\n"),
    );
    const fixes = aclRule.fix!({
      model,
      violations: aclRule.check(model),
      syntax: plantumlSyntax,
      options: undefined,
      readSource: () => source,
    });
    const { content, conflicts } = applyEdits(
      source,
      fixes.flatMap((f) => f.edits),
    );
    expect(conflicts).toEqual([]);
    const { model: after } = await loadPumlString(content);
    const edges = Object.values(after.elements).flatMap((e) =>
      e.relations.map((r) => `${e.name}->${r.to}`),
    );
    return { fixes, content, after, edges };
  };

  it("reuses the ACL that already calls the external system", async () => {
    const { content, after, edges } = await fixAll([
      'System_Ext(pay, "Payments")',
      'Container(pay_acl, "Pay ACL", $tags="acl")',
      'Container(orders, "Orders")',
      'Rel(pay_acl, pay, "charges", "HTTPS")',
      'Rel(orders, pay, "refunds", "HTTPS", $link="https://x")',
    ]);
    expect(content).not.toContain("orders_acl");
    expect(content).toContain(
      'Rel(pay_acl, pay, "refunds", "HTTPS", $link="https://x")',
    );
    expect(edges).toContain("orders->pay_acl");
    expect(edges).not.toContain("orders->pay");
    expect(aclRule.check(after)).toEqual([]);
  });

  it("drops a caller's edge the ACL already has instead of duplicating it", async () => {
    const { content } = await fixAll([
      'System_Ext(pay, "Payments")',
      'Container(pay_acl, "Pay ACL", $tags="acl")',
      'Container(orders, "Orders")',
      'Rel(orders, pay_acl, "charges")',
      'Rel(pay_acl, pay, "charges", "HTTPS")',
      'Rel(orders, pay, "charges", "HTTPS")',
    ]);
    expect(content.match(/Rel\(pay_acl, pay, "charges"/g)).toHaveLength(1);
    // the caller already reaches the ACL: no second hop
    expect(content.match(/Rel\(orders, pay_acl/g)).toHaveLength(1);
    expect(content).not.toContain("Rel(orders, pay,");
  });

  it("moves a relation declared before the reused ACL to after it", async () => {
    const { content, edges } = await fixAll([
      'System_Ext(pay, "Payments")',
      'Container(orders, "Orders")',
      'Rel(orders, pay, "refunds", "HTTPS")',
      'Container(pay_acl, "Pay ACL", $tags="acl")',
    ]);
    expect(content).toContain(
      'Container(pay_acl, "Pay ACL", $tags="acl")\nRel(orders, pay_acl, "refunds")\nRel(pay_acl, pay, "refunds", "HTTPS")',
    );
    expect(edges.toSorted()).toEqual(["orders->pay_acl", "pay_acl->pay"]);
  });

  it("routes several callers through one new ACL", async () => {
    const { fixes, content, after } = await fixAll([
      'Container(alpha, "Alpha")',
      'Container(beta, "Beta")',
      'System_Ext(pay, "Payments")',
      'Rel(alpha, pay, "a")',
      'Rel(beta, pay, "b")',
    ]);
    expect(fixes).toHaveLength(1);
    expect(fixes[0].description).toBe(
      "Add ACL pay_acl for pay (used by alpha, beta)",
    );
    expect(content.match(/Container\(pay_acl/g)).toHaveLength(1);
    expect(aclRule.check(after)).toEqual([]);
  });

  it("keeps fixes that write to different places apart", async () => {
    const { fixes } = await fixAll([
      'Container(alpha, "Alpha")',
      'Container(beta, "Beta")',
      'System_Ext(pay, "Payments")',
      'System_Ext(crm, "CRM")',
      'Rel(alpha, pay, "a")',
      'Rel(beta, crm, "b")',
    ]);
    expect(fixes.map((f) => f.description)).toEqual([
      "Add ACL pay_acl for pay (used by alpha)",
      "Add ACL crm_acl for crm (used by beta)",
    ]);
  });

  it("puts the ACL in front of a BiRel both ways", async () => {
    const { content, edges, after } = await fixAll([
      'Container(billing, "Billing")',
      'System_Ext(crm, "CRM")',
      'BiRel(billing, crm, "sync", "gRPC")',
    ]);
    expect(content).toContain('BiRel(billing, crm_acl, "sync")');
    expect(content).toContain('BiRel(crm_acl, crm, "sync", "gRPC")');
    expect(edges.toSorted()).toEqual([
      "billing->crm_acl",
      "crm->crm_acl",
      "crm_acl->billing",
      "crm_acl->crm",
    ]);
    expect(aclRule.check(after)).toEqual([]);
  });

  it("leaves an API gateway alone, with a warning", async () => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes } = await fixAll([
      'Container(edge, "API Gateway", "Kong")',
      'System_Ext(pay, "Payments")',
      'Rel(edge, pay, "proxies", "HTTPS")',
    ]);
    expect(fixes).toEqual([]);
    expect(String(warn.mock.calls[0][0])).toContain("skipping edge");
    warn.mockRestore();
  });

  it.each([
    ['Container(gw, "Edge")', "gw"],
    ['Container(x, "X", $tags="gateway")', "x"],
    ['Container(public_gw, "Edge")', "public_gw"],
  ])("recognises %s as a gateway", async (decl, name) => {
    const warn = vi.spyOn(consola, "warn").mockImplementation(() => {});
    const { fixes } = await fixAll([
      decl,
      'System_Ext(pay, "Payments")',
      `Rel(${name}, pay, "x")`,
    ]);
    expect(fixes).toEqual([]);
    warn.mockRestore();
  });

  it("does not take a name that merely contains `gw` for a gateway", async () => {
    const { fixes } = await fixAll([
      'Container(gwen, "Gwen")',
      'System_Ext(pay, "Payments")',
      'Rel(gwen, pay, "x")',
    ]);
    expect(fixes).toHaveLength(1);
  });

  it("an external Person is not a system to wrap", () => {
    const model = makeModel({
      elements: [
        { name: "notify", relations: [{ to: "partner" }] },
        { name: "partner", kind: "Person", external: true },
      ],
    });
    expect(aclRule.check(model)).toEqual([]);
  });

  it("skips an external system whose only fronting ACL has no source location", () => {
    const model = makeModel({
      elements: [
        { name: "orders", relations: [{ to: "pay" }] },
        { name: "pay_acl", tags: ["acl"], relations: [{ to: "pay" }] },
        { name: "pay", kind: "System", external: true },
      ],
    });
    const loc = {
      file: "f",
      start: { line: 1, col: 1, offset: 0 },
      end: { line: 1, col: 2, offset: 1 },
    };
    const withLoc = {
      ...model,
      elements: {
        ...model.elements,
        orders: {
          ...model.elements.orders,
          sourceLocation: loc,
          relations: [{ to: "pay", tags: [], sourceLocation: loc }],
        },
        pay_acl: { ...model.elements.pay_acl, sourceLocation: undefined },
      },
    };
    expect(
      aclRule.fix!({
        model: withLoc,
        violations: aclRule.check(withLoc),
        syntax: plantumlSyntax,
        options: undefined,
      }),
    ).toEqual([]);
  });
});

describe("aclRule.check — tags and message", () => {
  it("matches the ACL tag in any case", () => {
    const model = makeModel({
      elements: [
        { name: "y", tags: ["ACL"], relations: [{ to: "ext_system" }] },
        extSystem,
      ],
    });
    expect(aclRule.check(model)).toEqual([]);
  });

  it("names each external system once", () => {
    const model = makeModel({
      elements: [
        {
          name: "svc",
          relations: [
            { to: "ext_system", description: "a" },
            { to: "ext_system", description: "b" },
          ],
        },
        extSystem,
      ],
    });
    const [v] = aclRule.check(model);
    expect(v.message).toBe(
      "calls external system ext_system without an ACL layer",
    );
    expect(v.relatedLocations).toHaveLength(1);
  });
});
