import { fc, test } from "@fast-check/vitest";

import { apiGatewayRule } from "../../src/rules";
import { makeModel } from "../helpers/makeModel";

describe("apiGatewayRule.check", () => {
  it("returns no violations when ACL routes through gateway", () => {
    const model = makeModel({
      elements: [
        {
          name: "acl",
          tags: ["acl"],
          relations: [{ to: "ext", technology: "HTTPS via API Gateway" }],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    expect(apiGatewayRule.check(model)).toHaveLength(0);
  });

  it("violates when ACL bypasses gateway", () => {
    const model = makeModel({
      elements: [
        {
          name: "acl",
          tags: ["acl"],
          relations: [{ to: "ext", technology: "raw HTTP" }],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    const v = apiGatewayRule.check(model);
    expect(v).toHaveLength(1);
    expect(v[0].message).toMatch(/gateway/i);
  });

  it("matches the ACL tag in any case", () => {
    const model = makeModel({
      elements: [
        {
          name: "payments",
          tags: ["ACL"],
          relations: [{ to: "ext", technology: "raw HTTP" }],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    expect(apiGatewayRule.check(model)).toHaveLength(1);
  });

  it("non-ACL containers are not checked", () => {
    const model = makeModel({
      elements: [
        { name: "svc", relations: [{ to: "ext", technology: "raw" }] },
        { name: "ext", kind: "System", external: true },
      ],
    });
    expect(apiGatewayRule.check(model)).toHaveLength(0);
  });

  it("non-external targets are not checked", () => {
    const model = makeModel({
      elements: [
        {
          name: "acl",
          tags: ["acl"],
          relations: [{ to: "internal", technology: "raw" }],
        },
        { name: "internal" },
      ],
    });
    expect(apiGatewayRule.check(model)).toHaveLength(0);
  });

  it("anchors violation on the offending edge's sourceLocation", () => {
    const edgeLoc = {
      file: "arch.dsl",
      start: { line: 17, col: 3, offset: 250 },
      end: { line: 17, col: 40, offset: 287 },
    };
    const model = makeModel({
      elements: [
        {
          name: "acl",
          tags: ["acl"],
          relations: [
            { to: "ext", technology: "raw HTTP", sourceLocation: edgeLoc },
          ],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    const [v] = apiGatewayRule.check(model);
    expect(v.sourceLocation).toEqual(edgeLoc);
  });

  it("respects custom gatewayPattern", () => {
    const model = makeModel({
      elements: [
        {
          name: "acl",
          tags: ["acl"],
          relations: [{ to: "ext", technology: "via custom-proxy" }],
        },
        { name: "ext", kind: "System", external: true },
      ],
    });
    expect(
      apiGatewayRule.check(model, { gatewayPattern: /custom-proxy/i }),
    ).toHaveLength(0);
  });

  it("a global/sticky gatewayPattern is not stateful across relations", () => {
    const model = makeModel({
      elements: [
        {
          name: "gw_acl",
          tags: ["acl"],
          relations: [
            { to: "p1", technology: "Gateway" },
            { to: "p2", technology: "Gateway" },
          ],
        },
        { name: "p1", kind: "System", external: true },
        { name: "p2", kind: "System", external: true },
      ],
    });
    expect(
      apiGatewayRule.check(model, { gatewayPattern: /gateway/gi }),
    ).toEqual([]);
  });

  test.prop([
    fc.subarray(["g", "i", "m", "s", "u", "y"]),
    fc.integer({ min: 1, max: 6 }),
  ])(
    "property: verdict per relation is independent of RegExp flags and order",
    (flags, count) => {
      const pattern = new RegExp("Gateway", flags.join(""));
      const targets = Array.from({ length: count }, (_, i) => `p${i}`);
      const model = makeModel({
        elements: [
          {
            name: "gw_acl",
            tags: ["acl"],
            relations: targets.map((to) => ({ to, technology: "Gateway" })),
          },
          ...targets.map((name) => ({
            name,
            kind: "System" as const,
            external: true,
          })),
        ],
      });
      // Run twice: a stateful pattern would also leak between calls.
      expect(apiGatewayRule.check(model, { gatewayPattern: pattern })).toEqual(
        [],
      );
      expect(apiGatewayRule.check(model, { gatewayPattern: pattern })).toEqual(
        [],
      );
      // Flipping the pattern to something absent flags every relation.
      expect(
        apiGatewayRule.check(model, {
          gatewayPattern: new RegExp("absent", flags.join("")),
        }),
      ).toHaveLength(count);
    },
  );
});
