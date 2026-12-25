import { fc, test } from "@fast-check/vitest";

import { computeDiff } from "../../src/diff";
import type { RelationSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const SIDE = { source: "x", format: "plantuml" } as const;

describe("computeDiff — duplicate identical relations (P1.3)", () => {
  it("does not collapse two identical relations from baseline when only one survives", () => {
    // Both baseline relations are the same (from, to, technology) —
    // the Map<id, relation> approach silently dropped one and the
    // diff reported a false "no change" or worse, a description
    // change. Multiset matching pairs them by index: first ↔ first,
    // second → removed.
    const a = makeModel({
      elements: [
        {
          name: "api",
          relations: [
            { to: "db", technology: "HTTP" },
            { to: "db", technology: "HTTP" },
          ],
        },
        { name: "db" },
      ],
    });
    const b = makeModel({
      elements: [
        { name: "api", relations: [{ to: "db", technology: "HTTP" }] },
        { name: "db" },
      ],
    });
    const result = computeDiff(a, b, SIDE, SIDE);
    const relChanges = result.changes.filter((c) => c.entity === "relation");
    // One relation removed, none modified, none added.
    expect(relChanges.filter((c) => c.action === "removed")).toHaveLength(1);
    expect(relChanges.filter((c) => c.action === "modified")).toHaveLength(0);
    expect(relChanges.filter((c) => c.action === "added")).toHaveLength(0);
  });

  it("matches both duplicate relations when both sides have them", () => {
    const a = makeModel({
      elements: [
        {
          name: "api",
          relations: [
            { to: "db", technology: "HTTP" },
            { to: "db", technology: "HTTP" },
          ],
        },
        { name: "db" },
      ],
    });
    const b = a;
    const result = computeDiff(a, b, SIDE, SIDE);
    expect(result.changes).toHaveLength(0);
  });
});

describe("computeDiff — rename-aware relation matching (P2.4)", () => {
  it("does not emit relation removed/added pairs when only the source element was renamed", () => {
    const a = makeModel({
      elements: [
        {
          name: "user_service",
          label: "Users",
          relations: [{ to: "db" }],
        },
        { name: "db" },
      ],
    });
    const b = makeModel({
      elements: [
        { name: "users", label: "Users", relations: [{ to: "db" }] },
        { name: "db" },
      ],
    });
    const result = computeDiff(a, b, SIDE, SIDE);
    // Should see ONE rename change for the element. No relation diff —
    // the edge to `db` carries over via the rename map.
    expect(result.changes.filter((c) => c.entity === "element")).toHaveLength(
      1,
    );
    expect(result.changes.filter((c) => c.entity === "relation")).toHaveLength(
      0,
    );
  });

  it("does not emit relation diff when only the target was renamed", () => {
    const a = makeModel({
      elements: [
        { name: "api", relations: [{ to: "user_db" }] },
        { name: "user_db", label: "User Store" },
      ],
    });
    const b = makeModel({
      elements: [
        { name: "api", relations: [{ to: "users_db" }] },
        { name: "users_db", label: "User Store" },
      ],
    });
    const result = computeDiff(a, b, SIDE, SIDE);
    expect(result.changes.filter((c) => c.entity === "relation")).toHaveLength(
      0,
    );
  });

  it("still emits a real relation change after rename when technology truly changes", () => {
    const a = makeModel({
      elements: [
        {
          name: "user_service",
          label: "Users",
          relations: [{ to: "db", technology: "Postgres" }],
        },
        { name: "db" },
      ],
    });
    const b = makeModel({
      elements: [
        {
          name: "users",
          label: "Users",
          relations: [{ to: "db", technology: "CockroachDB" }],
        },
        { name: "db" },
      ],
    });
    const result = computeDiff(a, b, SIDE, SIDE);
    const relChange = result.changes.find((c) => c.entity === "relation");
    expect(relChange?.action).toBe("modified");
    expect(relChange?.fields).toContainEqual(
      expect.objectContaining({ field: "technology" }),
    );
  });
});

describe("computeDiff — relation properties (P2.5)", () => {
  it("detects properties bag change on a relation as semantic field", () => {
    const a = makeModel({
      elements: [
        {
          name: "a",
          relations: [{ to: "b", technology: "HTTP", properties: { v: "1" } }],
        },
        { name: "b" },
      ],
    });
    const b = makeModel({
      elements: [
        {
          name: "a",
          relations: [{ to: "b", technology: "HTTP", properties: { v: "2" } }],
        },
        { name: "b" },
      ],
    });
    const result = computeDiff(a, b, SIDE, SIDE);
    const relChange = result.changes.find((c) => c.entity === "relation");
    expect(relChange?.fields).toContainEqual(
      expect.objectContaining({ field: "properties" }),
    );
    expect(relChange?.severity).toBe("semantic");
  });
});

describe("computeDiff — absent vs empty optional text", () => {
  // Regression: PlantUML `Rel(a, b, "")` loads with no description while a
  // model-json produced by an external adapter carries `""`. The strict
  // comparison reported one phantom cosmetic change per such relation
  // (seen on examples/dotnet-monolith: "+ 2 cosmetic changes").
  it("treats an undefined and an empty relation description as equal", () => {
    const a = makeModel({
      elements: [
        { name: "orders", relations: [{ to: "inventory", technology: "Ref" }] },
        { name: "inventory" },
      ],
    });
    const b = makeModel({
      elements: [
        {
          name: "orders",
          relations: [{ to: "inventory", technology: "Ref", description: "" }],
        },
        { name: "inventory" },
      ],
    });

    expect(computeDiff(a, b, SIDE, SIDE).changes).toHaveLength(0);
  });

  it("treats an undefined and an empty boundary description as equal", () => {
    const a = makeModel({
      elements: [{ name: "orders" }],
      boundaries: [{ name: "mono", elementNames: ["orders"] }],
    });
    const b = makeModel({
      elements: [{ name: "orders" }],
      boundaries: [{ name: "mono", elementNames: ["orders"], description: "" }],
    });

    expect(computeDiff(a, b, SIDE, SIDE).changes).toHaveLength(0);
  });

  it("still reports a real description change", () => {
    const a = makeModel({
      elements: [
        { name: "orders", relations: [{ to: "inventory", technology: "Ref" }] },
        { name: "inventory" },
      ],
    });
    const b = makeModel({
      elements: [
        {
          name: "orders",
          relations: [
            { to: "inventory", technology: "Ref", description: "reserves" },
          ],
        },
        { name: "inventory" },
      ],
    });

    expect(computeDiff(a, b, SIDE, SIDE).changes).toEqual([
      expect.objectContaining({
        entity: "relation",
        action: "modified",
        severity: "cosmetic",
      }),
    ]);
  });
});

describe("computeDiff — repeated tags", () => {
  const tagged = (tags: string[]) =>
    makeModel({ elements: [{ name: "a", tags }] });

  const changes = (before: string[], after: string[]) =>
    computeDiff(tagged(before), tagged(after), SIDE, SIDE).changes;

  it("sees a tag that takes the place of a repeated one", () => {
    expect(changes(["x", "x"], ["x", "y"])).toEqual([
      expect.objectContaining({
        action: "modified",
        fields: [expect.objectContaining({ field: "tags", added: ["y"] })],
      }),
    ]);
  });

  it("a repeated tag alone is no change", () => {
    expect(changes(["x", "x"], ["x"])).toEqual([]);
  });
});

describe("computeDiff — link and sprite of a relation", () => {
  it.each(["link", "sprite"] as const)("reports a changed %s", (field) => {
    const model = (value?: string) =>
      makeModel({
        elements: [
          { name: "a", relations: [{ to: "b", [field]: value }] },
          { name: "b" },
        ],
      });
    const changesOf = (before?: string, after?: string) =>
      computeDiff(model(before), model(after), SIDE, SIDE).changes;

    expect(changesOf("v1", "v2")).toMatchObject([
      {
        entity: "relation",
        action: "modified",
        severity: "cosmetic",
        fields: [{ field, before: "v1", after: "v2" }],
      },
    ]);
    expect(changesOf(undefined, "v2")).toHaveLength(1);
    expect(changesOf("v1", "v1")).toEqual([]);
    expect(changesOf(undefined, "")).toEqual([]);
  });
});

describe("computeDiff — several relations between the same elements", () => {
  const changesOf = (
    before: readonly RelationSpec[],
    after: readonly RelationSpec[],
  ) => {
    const model = (relations: readonly RelationSpec[]) =>
      makeModel({ elements: [{ name: "a", relations }, { name: "b" }] });
    return computeDiff(model(before), model(after), SIDE, SIDE).changes;
  };
  const reads = { to: "b", technology: "HTTP", description: "reads" };
  const creates = { to: "b", technology: "HTTP", description: "creates" };
  const sends = { ...reads, description: "sends", tags: ["async"] };

  it("finds no change in a reorder", () => {
    expect(changesOf([reads, creates], [creates, reads])).toEqual([]);
    expect(changesOf([reads, sends], [sends, reads])).toEqual([]);
  });

  it("reports the relation that is gone, not its neighbour", () => {
    expect(changesOf([reads, creates], [creates])).toMatchObject([
      { action: "removed" },
    ]);
    expect(changesOf([creates], [reads, creates])).toMatchObject([
      { action: "added" },
    ]);
  });

  it("pairs what is left by position", () => {
    expect(
      changesOf([reads, creates], [creates, { ...reads, description: "x" }]),
    ).toMatchObject([
      { action: "modified", fields: [{ before: "reads", after: "x" }] },
    ]);
  });

  it("reports swapped steps of an ordered sequence", () => {
    const steps = (first: RelationSpec, second: RelationSpec) => [
      { ...first, order: 1 },
      { ...second, order: 2 },
    ];
    expect(
      changesOf(steps(reads, creates), steps(creates, reads)),
    ).toHaveLength(2);
    expect(
      changesOf(steps(reads, creates), steps(reads, creates).toReversed()),
    ).toEqual([]);
  });

  const relations = fc.array(
    fc.record({
      to: fc.constant("b"),
      description: fc.constantFrom("x", "y", "z"),
      tags: fc.subarray(["p", "q"]),
      technology: fc.constantFrom("HTTP", "gRPC"),
      order: fc.option(fc.constantFrom(1, 2), { nil: undefined }),
    }),
    { maxLength: 6 },
  );

  test.prop([relations, relations])(
    "swapping the sides swaps added and removed",
    (left, right) => {
      const flipped = { added: "removed", removed: "added" } as const;
      const forth = changesOf(left, right).map(({ action, fields }) => ({
        action: flipped[action as "added"] ?? action,
        fields: fields.map((f) => [f.field, f.after, f.before]),
      }));
      const back = changesOf(right, left).map(({ action, fields }) => ({
        action,
        fields: fields.map((f) => [f.field, f.before, f.after]),
      }));
      const sorted = (list: readonly unknown[]) =>
        list.map((item) => JSON.stringify(item)).sort();
      expect(sorted(forth)).toEqual(sorted(back));
    },
  );
});

describe("computeDiff — RFC 6902 patch", () => {
  type Json = Record<string, unknown>;
  const toJson = (value: unknown): Json =>
    JSON.parse(
      JSON.stringify(value, (key, item: unknown) =>
        key === "sourceLocation" ? undefined : item,
      ),
    ) as Json;

  /** As strict as the RFC: `remove` and `replace` need an existing target. */
  const apply = (document: Json, patch: unknown): Json => {
    for (const operation of toJson({ patch }).patch as Json[]) {
      const keys = String(operation.path)
        .split("/")
        .slice(1)
        .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
      const last = keys.pop()!;
      let parent = document;
      for (const key of keys) parent = parent[key] as Json;
      if (operation.op !== "add") expect(parent).toHaveProperty([last]);
      if (operation.op === "remove") delete parent[last];
      else {
        expect(operation).toHaveProperty("value");
        parent[last] = operation.value;
      }
    }
    return document;
  };

  const text = fc.option(fc.constantFrom("x", "y"), { nil: undefined });
  const node = fc.record({
    technology: text,
    link: text,
    description: text,
    tags: fc.subarray(["p", "q"]),
  });
  const model = fc
    .record({
      a: fc.record({ element: node, sprite: text, relation: node }),
      "b/~c": fc.option(node, { nil: undefined }),
      boundary: node,
      workspace: text,
    })
    .map(({ a, "b/~c": other, boundary, workspace }) => ({
      ...makeModel({
        elements: [
          {
            name: "a",
            ...a.element,
            sprite: a.sprite,
            relations: [{ to: "a", ...a.relation }],
          },
          ...(other ? [{ name: "b/~c", ...other }] : []),
        ],
        boundaries: [{ name: "s", ...boundary }],
      }),
      ...(workspace ? { workspace: { name: workspace } } : {}),
    }));

  test.prop([model, model])("turns the old model into the new", (old, next) => {
    const { patch } = computeDiff(old, next, SIDE, SIDE, { withPatch: true });
    expect(apply(toJson(old), patch)).toEqual(toJson(next));
  });
});
