import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { executeCheck } from "../../src/cli/commands/check";
import { loadModel } from "../../src/cli/loadModel";
import type { AactConfig } from "../../src/config";
import type { Model, SourceLocation } from "../../src/model";
import { crudRule } from "../../src/rules";
import type { RuleDefinition, SourceEdit } from "../../src/rules/types";

// Real loaders, real files: the fix pipeline end to end, minus the CLI shell.

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aact-fixpipe-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

// `.puml` bodies get the @startuml / @enduml frame (in the body's EOL).
const source = async (name: string, text: string): Promise<string> => {
  const file = path.join(dir, name);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const framed =
    name.endsWith(".puml") && !text.startsWith("@startuml")
      ? `@startuml${eol}${text}@enduml${eol}`
      : text;
  await writeFile(file, framed);
  return file;
};

const pumlConfig = (
  file: string,
  over: Partial<AactConfig> = {},
): AactConfig => ({
  source: { type: "plantuml", path: file },
  ...over,
});

describe("check --fix — fixesApplied.count", () => {
  it("does not count a fix whose every edit was dropped as a conflict", async () => {
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    const rewrite = (name: string, content: string): RuleDefinition => ({
      name,
      description: name,
      check: () => [{ target: "svc", targetKind: "element", message: name }],
      fix: ({ model }) => [
        {
          ruleId: name,
          description: name,
          edits: [
            {
              kind: "replace",
              range: model.elements.svc.sourceLocation!,
              content,
            },
          ],
        },
      ],
    });
    const result = await executeCheck(
      pumlConfig(file, {
        customRules: [
          rewrite("rewriteA", 'Container(svc, "A")'),
          rewrite("rewriteB", 'Container(svc, "B")'),
        ],
      }),
      { fix: true },
    );
    expect(result.data.suggestedFixes).toHaveLength(2);
    expect(result.data.fixesApplied?.count).toBe(1);
    expect(
      result.diagnostics?.filter((d) => d.kind === "fix.editConflict"),
    ).toHaveLength(1);
    expect(await readFile(file, "utf8")).toContain('Container(svc, "A")\n');
  });
});

describe("check --fix — a fix lands whole or not at all", () => {
  it("drops every edit of a fix that overlaps an earlier one", async () => {
    // Before, the second fix's new element landed while its redirect was
    // dropped as a conflict — an orphan element, "2 fixes applied".
    const file = await source(
      "a.puml",
      [
        'Container(svc, "Svc")',
        'Container(api, "API")',
        'Rel(svc, api, "calls")',
        "",
      ].join("\n"),
    );
    const rule = (
      name: string,
      edits: (model: Model) => SourceEdit[],
    ): RuleDefinition => ({
      name,
      description: name,
      check: () => [{ target: "svc", targetKind: "element", message: name }],
      fix: ({ model }) => [
        { ruleId: name, description: `${name} fix`, edits: edits(model) },
      ],
    });
    const relation = (model: Model) =>
      model.elements.svc.relations[0].sourceLocation!;
    const result = await executeCheck(
      pumlConfig(file, {
        customRules: [
          rule("first", (model) => [
            {
              kind: "replace",
              range: relation(model),
              content: 'Rel(svc, api, "first")',
            },
          ]),
          rule("second", (model) => [
            {
              kind: "insert-after",
              anchor: model.elements.svc.sourceLocation!,
              content: '\nContainer(orphan, "Orphan")',
            },
            {
              kind: "replace",
              range: relation(model),
              content: 'Rel(svc, orphan, "second")',
            },
          ]),
        ],
      }),
      { fix: true },
    );
    const after = await readFile(file, "utf8");
    expect(after).toContain('Rel(svc, api, "first")');
    expect(after).not.toContain("orphan");
    expect(result.data.fixesApplied?.count).toBe(1);
    expect(result.data.fixesApplied?.skipped).toEqual([
      {
        index: 1,
        ruleId: "second",
        description: "second fix",
        fixableOnRerun: false,
      },
    ]);
    const conflicts = result.diagnostics?.filter(
      (d) => d.kind === "fix.editConflict",
    );
    expect(conflicts).toHaveLength(1);
    expect(conflicts?.[0].context).toMatchObject({
      rule: "second",
      keptRule: "first",
    });
  });

  it("drops a fix whose own edits overlap each other", async () => {
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    const selfClash: RuleDefinition = {
      name: "selfClash",
      description: "selfClash",
      check: () => [{ target: "svc", targetKind: "element", message: "x" }],
      fix: ({ model }) => {
        const range = model.elements.svc.sourceLocation!;
        return [
          {
            ruleId: "selfClash",
            description: "clashes with itself",
            edits: [
              { kind: "replace", range, content: 'Container(svc, "A")' },
              { kind: "remove", range },
            ],
          },
        ];
      },
    };
    const result = await executeCheck(
      pumlConfig(file, { customRules: [selfClash] }),
      { fix: true },
    );
    expect(result.data.fixesApplied?.count).toBe(0);
    expect(
      result.diagnostics?.find((d) => d.kind === "fix.editConflict")?.message,
    ).toContain("another edit of the same fix");
    expect(await readFile(file, "utf8")).toContain('Container(svc, "Svc")');
  });

  it("skips a fix that relies on a deduplicated edit of a skipped fix", async () => {
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    const rule = (
      name: string,
      edits: (range: SourceLocation) => SourceEdit[],
    ): RuleDefinition => ({
      name,
      description: name,
      check: () => [{ target: "svc", targetKind: "element", message: name }],
      fix: ({ model }) => [
        {
          ruleId: name,
          description: name,
          edits: edits(model.elements.svc.sourceLocation!),
        },
      ],
    });
    const insert = (range: SourceLocation): SourceEdit => ({
      kind: "insert-after",
      anchor: range,
      content: "\n' shared",
    });
    const result = await executeCheck(
      pumlConfig(file, {
        customRules: [
          // first wins the whole declaration
          rule("first", (range) => [
            { kind: "replace", range, content: 'Container(svc, "A")' },
          ]),
          // clashes with `first`, owns the shared insert
          rule("second", (range) => [
            insert(range),
            { kind: "replace", range, content: 'Container(svc, "B")' },
          ]),
          // shares the insert with `second`, otherwise clean
          rule("third", (range) => [
            insert(range),
            {
              kind: "insert-before",
              anchor: range,
              content: "' third\n",
            },
          ]),
        ],
      }),
      { fix: true },
    );
    expect(result.data.fixesApplied?.skipped?.map((s) => s.ruleId)).toEqual([
      "second",
      "third",
    ]);
    const after = await readFile(file, "utf8");
    expect(after).not.toContain("shared");
    expect(after).not.toContain("third");
    expect(
      result.diagnostics?.some((d) => d.context?.requires === "second"),
    ).toBe(true);
  });
});

describe("check --fix — rewired relations keep what the author wrote", () => {
  const edges = async (config: AactConfig) => {
    const { model } = await loadModel(config);
    return Object.values(model.elements).flatMap((e) =>
      e.relations.map((r) => ({ from: e.name, ...r })),
    );
  };

  it("keeps the direction of Rel_Back and drops BiRel's reverse edge", async () => {
    const file = await source(
      "a.puml",
      [
        'Container(orders, "Orders")',
        'Container(billing, "Billing")',
        'ContainerDb(orders_db, "Orders DB", "PostgreSQL")',
        'ContainerDb(billing_db, "Billing DB", "PostgreSQL")',
        'Rel_Back_Neighbor(orders_db, orders, "reads", "SQL")',
        'BiRel(billing, billing_db, "writes", "SQL")',
        "",
      ].join("\n"),
    );
    const config = pumlConfig(file, { rules: { crud: true } });
    const result = await executeCheck(config, { fix: true });
    expect(result.exitCode).toBe(0);
    const pairs = (await edges(config)).map((e) => `${e.from}->${e.to}`);
    expect(pairs).toContain("orders->orders_repo");
    expect(pairs).toContain("billing->billing_repo");
    expect(pairs).not.toContain("orders_repo->orders");
    expect(pairs).not.toContain("billing_repo->billing");
    // a second run has nothing left to do
    const again = await executeCheck(config, { fix: true });
    expect(again.data.violations).toEqual([]);
  });

  it("keeps a Structurizr identifier and properties block", async () => {
    const file = await source(
      "a.dsl",
      [
        "workspace {",
        "  model {",
        '    pay = softwareSystem "Pay" "" "External"',
        '    s = softwareSystem "S" {',
        '      orders = container "Orders"',
        '      r2 = orders -> pay "charges" "HTTPS" {',
        '        url "https://wiki/x"',
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const config: AactConfig = {
      source: { type: "structurizr", path: file },
      rules: { acl: true },
    };
    const result = await executeCheck(config, { fix: true });
    expect(result.exitCode).toBe(0);
    expect(await readFile(file, "utf8")).toContain(
      'r2 = pay_acl -> pay "charges" "HTTPS" {',
    );
    const toPay = (await edges(config)).find((e) => e.to === "pay");
    expect(toPay).toMatchObject({ from: "pay_acl", link: "https://wiki/x" });
  });
});

describe("check --fix — CRLF sources", () => {
  it("inserts CRLF lines into a CRLF file", async () => {
    const file = await source(
      "a.puml",
      [
        "@startuml",
        'Container(orders, "Orders")',
        'ContainerDb(orders_db, "Orders DB")',
        'Rel(orders, orders_db, "reads")',
        "@enduml",
        "",
      ].join("\r\n"),
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { crud: true } }),
      { fix: true },
    );
    expect(result.exitCode).toBe(0);
    const after = await readFile(file, "utf8");
    expect(after).toContain("orders_repo");
    expect(after.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("leaves LF files LF", async () => {
    const file = await source(
      "a.puml",
      'Container(orders, "Orders")\nContainerDb(orders_db, "DB")\nRel(orders, orders_db, "")\n',
    );
    await executeCheck(pumlConfig(file, { rules: { crud: true } }), {
      fix: true,
    });
    expect(await readFile(file, "utf8")).not.toContain("\r");
  });
});

describe("check --fix — a UTF-8 BOM", () => {
  it.each([
    [
      "a.puml",
      '@startuml\nContainer(orders, "Orders")\nContainerDb(orders_db, "DB")\nRel(orders, orders_db, "reads")\n@enduml\n',
    ],
    [
      "a.dsl",
      'workspace {\n  model {\n    s = softwareSystem "Shop" {\n      orders = container "Orders"\n      orders_db = container "DB" "" "" "Database"\n      orders -> orders_db "reads"\n    }\n  }\n}\n',
    ],
  ])("keeps it in %s and still lands every edit", async (name, text) => {
    const file = path.join(dir, name);
    await writeFile(file, `\uFEFF${text}`);
    const result = await executeCheck(
      {
        source: {
          type: name.endsWith(".dsl") ? "structurizr" : "plantuml",
          path: file,
        },
        rules: { crud: true },
      },
      { fix: true },
    );
    expect(result.exitCode).toBe(0);
    const after = await readFile(file, "utf8");
    expect(after.startsWith("\uFEFF")).toBe(true);
    expect(after).toContain("orders_repo");
  });
});

describe("check --fix — fix.skipped is only for withheld fixes", () => {
  it("an owner inferred from the boundary is not reported as skipped", async () => {
    const file = await source(
      "a.puml",
      [
        'System_Boundary(shop, "Shop") {',
        '  Container(beta, "B")',
        '  ContainerDb(orders_db, "DB")',
        "}",
        'Container(alpha, "A")',
        'Rel(alpha, orders_db, "")',
        'Rel(beta, orders_db, "")',
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { dbPerService: true } }),
      { "dry-run": true },
    );
    expect(result.data.suggestedFixes).toHaveLength(1);
    expect(result.data.suggestedFixes[0].description).toContain(
      "owner inferred",
    );
    expect(result.diagnostics?.some((d) => d.kind === "fix.skipped")).toBe(
      false,
    );
  });

  it("an owner that can't be inferred is reported as skipped", async () => {
    const file = await source(
      "a.puml",
      [
        'Container(alpha, "A")',
        'Container(beta, "B")',
        'ContainerDb(orders_db, "DB")',
        'Rel(alpha, orders_db, "")',
        'Rel(beta, orders_db, "")',
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { dbPerService: true } }),
      { "dry-run": true },
    );
    expect(result.data.suggestedFixes).toHaveLength(0);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "fix.skipped",
        message: expect.stringContaining("cannot tell which of alpha, beta"),
      }),
    );
  });

  it("a co-owner left alone is reported as skipped", async () => {
    const file = await source(
      "a.puml",
      [
        'Container(repo_a, "A", $tags="repo")',
        'Container(repo_b, "B", $tags="repo")',
        'ContainerDb(orders_db, "DB")',
        'Rel(repo_a, orders_db, "")',
        'Rel(repo_b, orders_db, "")',
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { dbPerService: true } }),
      { "dry-run": true },
    );
    expect(result.data.suggestedFixes).toHaveLength(0);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "fix.skipped",
        context: { rule: "dbPerService" },
      }),
    );
  });
});

describe("check — a misbehaving rule names itself", () => {
  const run = async (rule: RuleDefinition) => {
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    return executeCheck(pumlConfig(file, { customRules: [rule] }), {});
  };

  it("a custom rule that throws in check()", async () => {
    await expect(
      run({
        name: "boom",
        description: "x",
        check: () => {
          throw new Error("kaput");
        },
      }),
    ).rejects.toMatchObject({
      kind: "config.invalidCustomRule",
      message: 'Rule "boom" threw in check(): kaput',
      context: { rule: "boom", hook: "check" },
    });
  });

  it("a custom rule that throws a non-Error in fix()", async () => {
    await expect(
      run({
        name: "boomfix",
        description: "x",
        check: () => [{ target: "svc", targetKind: "element", message: "m" }],
        fix: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- the case under test
          throw "nope";
        },
      }),
    ).rejects.toMatchObject({
      kind: "config.invalidCustomRule",
      message: 'Rule "boomfix" threw in fix(): nope',
    });
  });

  it("a v2-style violation without `target`", async () => {
    await expect(
      run({
        name: "v2style",
        description: "x",
        check: () =>
          [{ container: "svc", message: "old shape" }] as unknown as ReturnType<
            RuleDefinition["check"]
          >,
      }),
    ).rejects.toMatchObject({
      kind: "config.invalidCustomRule",
      message: expect.stringMatching(
        /^Rule "v2style" returned an invalid violation at index 0 \(got: container, message\)/,
      ),
    });
  });

  it.each([
    ["a non-array", undefined],
    ["an invalid violation at index 0 (got: string)", ["oops"]],
    ["an invalid violation at index 0 (got: {})", [{}]],
  ])("rejects %s", async (detail, returned) => {
    await expect(
      run({
        name: "bad",
        description: "x",
        check: () => returned as unknown as ReturnType<RuleDefinition["check"]>,
      }),
    ).rejects.toMatchObject({
      message: expect.stringContaining(`Rule "bad" returned ${detail}`),
    });
  });

  it("a built-in rule that throws is an internal error naming it", async () => {
    vi.spyOn(crudRule, "check").mockImplementation(() => {
      throw new Error("bug");
    });
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    await expect(
      executeCheck(pumlConfig(file, { rules: { crud: true } }), {}),
    ).rejects.toMatchObject({
      kind: "internal.unexpected",
      message: 'Rule "crud" threw in check(): bug',
    });
  });
});

describe("check --fix — Structurizr", () => {
  it("hierarchical identifiers: the new repo resolves after reload", async () => {
    const file = await source(
      "workspace.dsl",
      [
        "workspace {",
        "  !identifiers hierarchical",
        "  model {",
        '    shop = softwareSystem "Shop" {',
        '      api = container "API"',
        '      ordersDb = container "Orders DB" "" "PostgreSQL"',
        '      api -> ordersDb "reads" "SQL"',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      {
        source: { type: "structurizr", path: file },
        rules: { crud: true, dbPerService: true },
      },
      { fix: true },
    );
    expect(result.exitCode).toBe(0);
    expect(result.data.fixesApplied).toMatchObject({
      count: 1,
      remaining: 0,
      resolved: 1,
    });
    expect(
      result.diagnostics?.filter((d) => d.kind === "model.loaderWarning"),
    ).toEqual([]);
  });
});

describe("check --fix — multi-file writes are all-or-nothing", () => {
  it("restores an included file when writing the entry file fails", async () => {
    const { chmod, mkdir } = await import("node:fs/promises");
    await mkdir(path.join(dir, "inc"));
    const inc = path.join(dir, "inc", "db.puml");
    const incText = 'ContainerDb(orders_db, "Orders DB")\n';
    await writeFile(inc, incText);
    const main = await source(
      "main.puml",
      [
        "@startuml",
        "!include inc/db.puml",
        'Container(orders, "Orders")',
        'Rel(orders, orders_db, "reads")',
        "@enduml",
        "",
      ].join("\n"),
    );
    const mainText = await readFile(main, "utf8");
    await chmod(main, 0o444);
    try {
      await expect(
        executeCheck(pumlConfig(main, { rules: { crud: true } }), {
          fix: true,
        }),
      ).rejects.toThrow();
      expect(await readFile(inc, "utf8")).toBe(incText);
      expect(await readFile(main, "utf8")).toBe(mainText);
    } finally {
      await chmod(main, 0o644);
    }
  });
});

describe("check --fix — a fix that breaks the model is rolled back", () => {
  it("restores the file and fails with fix.rolledBack on a new loader issue", async () => {
    const text =
      'Container(svc, "Svc")\nContainer(api, "API")\nRel(svc, api, "calls")\n';
    const file = await source("a.puml", text);
    const before = await readFile(file, "utf8");
    // Rewires the relation to an element that doesn't exist: the reloaded
    // model has a dangling relation the original didn't.
    const dangle: RuleDefinition = {
      name: "dangle",
      description: "dangle",
      check: () => [{ target: "svc", targetKind: "element", message: "x" }],
      fix: ({ model }) => [
        {
          ruleId: "dangle",
          description: "dangle",
          edits: [
            {
              kind: "replace",
              range: model.elements.svc.relations[0].sourceLocation!,
              content: 'Rel(svc, ghost, "calls")',
            },
          ],
        },
      ],
    };
    await expect(
      executeCheck(pumlConfig(file, { customRules: [dangle] }), { fix: true }),
    ).rejects.toMatchObject({
      kind: "fix.rolledBack",
      message: expect.stringContaining("ghost"),
    });
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("keeps issues the source already had out of the verdict", async () => {
    // The dangling relation predates the fix; the fix itself is clean.
    const file = await source(
      "a.puml",
      [
        'Container(orders, "Orders")',
        'ContainerDb(orders_db, "Orders DB")',
        'Rel(orders, ghost, "calls")',
        'Rel(orders, orders_db, "reads")',
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { crud: true } }),
      { fix: true },
    );
    expect(result.exitCode).toBe(0);
    expect(result.data.fixesApplied?.count).toBe(1);
  });
});

describe("check --fix — Structurizr nested relationships", () => {
  it("acl moves a nested relationship next to the new ACL instead of dropping it", async () => {
    const file = await source(
      "workspace.dsl",
      [
        "workspace {",
        "  model {",
        '    s = softwareSystem "S" {',
        '      api = container "API" {',
        '        -> ext "calls"',
        "      }",
        "    }",
        '    ext = softwareSystem "Ext" {',
        '      tags "External"',
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    const result = await executeCheck(
      { source: { type: "structurizr", path: file }, rules: { acl: true } },
      { fix: true },
    );
    expect(result.exitCode).toBe(0);
    expect(
      result.diagnostics?.filter((d) => d.kind === "model.loaderWarning"),
    ).toEqual([]);
    const text = await readFile(file, "utf8");
    expect(text).toContain(
      [
        '      api = container "API" {',
        "      }",
        '      ext_acl = container "Ext ACL" {',
      ].join("\n"),
    );
    expect(text).toContain('      api -> ext_acl "calls"\n');
    expect(text).toContain('      ext_acl -> ext "calls"\n');
  });
});

describe("check --fix — fixesApplied.introduced counts violations", () => {
  it("two new findings on one node count as two", async () => {
    const file = await source("a.puml", 'Container(svc, "Svc")\n');
    let fixed = false;
    const twice: RuleDefinition = {
      name: "twice",
      description: "twice",
      // Before the fix: one finding. After: two on the same node.
      check: () =>
        fixed
          ? [
              { target: "svc", targetKind: "element", message: "a" },
              { target: "svc", targetKind: "element", message: "b" },
            ]
          : [{ target: "svc", targetKind: "element", message: "a" }],
      fix: ({ model }) => {
        fixed = true;
        return [
          {
            ruleId: "twice",
            description: "twice",
            edits: [
              {
                kind: "replace",
                range: model.elements.svc.sourceLocation!,
                content: 'Container(svc, "Svc2")',
              },
            ],
          },
        ];
      },
    };
    const result = await executeCheck(
      pumlConfig(file, { customRules: [twice] }),
      { fix: true },
    );
    expect(result.data.fixesApplied).toMatchObject({
      resolved: 0,
      introduced: 1,
      remaining: 2,
    });
  });
});

describe("check — nothing enabled", () => {
  it("warns instead of passing silently when no rule runs", async () => {
    const file = await source("a.puml", 'Container(a, "A")\n');
    const result = await executeCheck(pumlConfig(file), {});
    expect(result.exitCode).toBe(0);
    expect(result.diagnostics?.map((d) => [d.kind, d.severity])).toContainEqual(
      ["config.noRulesEnabled", "warning"],
    );
  });

  it("stays quiet when a rule runs", async () => {
    const file = await source("a.puml", 'Container(a, "A")\n');
    const result = await executeCheck(
      pumlConfig(file, { rules: { acyclic: true } }),
      {},
    );
    expect(result.diagnostics?.map((d) => d.kind)).not.toContain(
      "config.noRulesEnabled",
    );
  });
});

describe("check --fix — custom rule contract", () => {
  const svc = 'Container(svc, "Svc")\n';
  const ok = () => [
    { target: "svc", targetKind: "element" as const, message: "m" },
  ];
  const run = async (rule: Partial<RuleDefinition>, fix = true) => {
    const file = await source("a.puml", svc);
    return executeCheck(
      pumlConfig(file, {
        customRules: [
          { name: "custom", description: "custom", check: ok, ...rule },
        ] as RuleDefinition[],
      }),
      { fix },
    );
  };

  it.each([
    [
      "an async check",
      { check: () => Promise.resolve(ok()) },
      "must be synchronous",
    ],
    [
      "a violation without targetKind",
      { check: () => [{ target: "svc", message: "m" }] },
      "invalid violation at index 0",
    ],
    [
      "a violation with a bad targetKind",
      { check: () => [{ target: "svc", targetKind: "banana", message: "m" }] },
      "invalid violation at index 0",
    ],
    ["a non-array fix result", { fix: () => ({}) }, "a non-array"],
    ["an async fix", { fix: () => Promise.resolve([]) }, "must be synchronous"],
    ["a null fix entry", { fix: () => [null] }, "a non-object fix at index 0"],
    [
      "a fix of another rule",
      { fix: () => [{ ruleId: "crud", description: "d", edits: [] }] },
      'ruleId "crud"',
    ],
    [
      "a fix without a description",
      { fix: () => [{ ruleId: "custom", edits: [] }] },
      "without a string description",
    ],
    [
      "a fix without edits",
      { fix: () => [{ ruleId: "custom", description: "d", edits: null }] },
      "without an edits array",
    ],
    [
      "an edit of an unknown kind",
      {
        fix: () => [
          { ruleId: "custom", description: "d", edits: [{ kind: "zap" }] },
        ],
      },
      'unknown kind "zap"',
    ],
    [
      "an edit that isn't an object",
      { fix: () => [{ ruleId: "custom", description: "d", edits: [1] }] },
      "not an object",
    ],
    [
      "an edit without a location",
      {
        fix: () => [
          {
            ruleId: "custom",
            description: "d",
            edits: [{ kind: "remove", range: { file: "x" } }],
          },
        ],
      },
      "no valid range location",
    ],
  ] as unknown as [string, Partial<RuleDefinition>, string][])(
    "names the rule for %s",
    async (_label, rule, detail) => {
      const failure = run(rule);
      await expect(failure).rejects.toMatchObject({
        kind: "config.invalidCustomRule",
      });
      await expect(failure).rejects.toThrow(/Rule "custom"/);
      await expect(failure).rejects.toThrow(detail);
    },
  );

  it("rejects an edit without content", async () => {
    await expect(
      run({
        fix: ({ model }) => [
          {
            ruleId: "custom",
            description: "d",
            edits: [
              {
                kind: "insert-after",
                anchor: model.elements.svc.sourceLocation!,
              } as SourceEdit,
            ],
          },
        ],
      }),
    ).rejects.toThrow("no string content");
  });

  it("rejects an edit past the end of the file before writing anything", async () => {
    const file = await source("a.puml", svc);
    const failure = executeCheck(
      pumlConfig(file, {
        customRules: [
          {
            name: "custom",
            description: "custom",
            check: ok,
            fix: ({ model }) => {
              const loc = model.elements.svc.sourceLocation!;
              const far = { ...loc.end, offset: 999_999 };
              return [
                {
                  ruleId: "custom",
                  description: "d",
                  edits: [
                    {
                      kind: "insert-after",
                      anchor: { ...loc, start: far, end: far },
                      content: "X",
                    },
                  ],
                },
              ];
            },
          },
        ],
      }),
      { fix: true },
    );
    await expect(failure).rejects.toMatchObject({
      kind: "config.invalidCustomRule",
    });
    await expect(failure).rejects.toThrow("outside");
    expect(await readFile(file, "utf8")).toBe(`@startuml\n${svc}@enduml\n`);
  });

  it("refuses to edit a file the model wasn't loaded from", async () => {
    const other = path.join(dir, "other.txt");
    await writeFile(other, "keep");
    await expect(
      run({
        fix: ({ model }) => [
          {
            ruleId: "custom",
            description: "d",
            edits: [
              {
                kind: "insert-after",
                anchor: { ...model.elements.svc.sourceLocation!, file: other },
                content: "PWNED",
              },
            ],
          },
        ],
      }),
    ).rejects.toThrow("not a source file of the model");
    expect(await readFile(other, "utf8")).toBe("keep");
  });

  it.each([null, [1], true, "x"])(
    "passes undefined options for a %j config value",
    async (value) => {
      const file = await source("a.puml", svc);
      const seen: unknown[] = [];
      await executeCheck(
        pumlConfig(file, {
          rules: { custom: value as never },
          customRules: [
            {
              name: "custom",
              description: "custom",
              check: (_model, options) => {
                seen.push(options);
                return [];
              },
            },
          ],
        }),
        {},
      );
      expect(seen).toEqual([undefined]);
    },
  );
});

describe("check --fix — the source must stay what the model was built from", () => {
  it("writes nothing when the file changes before the fix lands", async () => {
    const file = await source(
      "a.puml",
      'Container(orders, "Orders")\nContainerDb(orders_db, "DB")\nRel(orders, orders_db, "reads")\n',
    );
    const edited = "@startuml\n' edited meanwhile\n@enduml\n";
    const meddler: RuleDefinition = {
      name: "meddler",
      description: "meddler",
      check: () => [],
    };
    // The file changes after the model (and the fixes) were computed.
    const { writeFileSync } = await import("node:fs");
    const crudWithEdit: RuleDefinition = {
      ...crudRule,
      name: "crudEdit",
      fix: (ctx) => {
        const fixes = crudRule.fix!({ ...ctx, options: undefined });
        writeFileSync(file, edited);
        return fixes.map((f) => ({ ...f, ruleId: "crudEdit" }));
      },
    };
    const failure = executeCheck(
      pumlConfig(file, { customRules: [meddler, crudWithEdit] }),
      { fix: true },
    );
    await expect(failure).rejects.toMatchObject({ kind: "fix.sourceChanged" });
    expect(await readFile(file, "utf8")).toBe(edited);
  });

  it("refuses a source that isn't UTF-8", async () => {
    const file = path.join(dir, "latin1.puml");
    await writeFile(
      file,
      Buffer.concat([
        Buffer.from('@startuml\nContainer(orders, "Caf'),
        Buffer.from([233]),
        Buffer.from(
          '")\nContainerDb(orders_db, "DB")\nRel(orders, orders_db, "reads")\n@enduml\n',
        ),
      ]),
    );
    const before = await readFile(file);
    await expect(
      executeCheck(pumlConfig(file, { rules: { crud: true } }), { fix: true }),
    ).rejects.toMatchObject({ kind: "fix.sourceNotUtf8" });
    expect((await readFile(file)).equals(before)).toBe(true);
  });
});

describe("check --fix — constructs made by a macro", () => {
  it("fixes declarations and leaves the macro and its calls alone", async () => {
    const macro = [
      "!procedure $svc($id)",
      'Container($id, "$id", "Go")',
      'ContainerDb($id##_db, "$id DB", "PostgreSQL")',
      'Rel($id, $id##_db, "Reads")',
      "!endprocedure",
      '$svc("orders")',
      "",
    ].join("\n");
    const file = await source(
      "a.puml",
      `${macro}Container(plain, "Plain")\nContainerDb(plain_db, "DB")\nRel(plain, plain_db, "reads")\n`,
    );
    const result = await executeCheck(
      pumlConfig(file, { rules: { crud: true } }),
      { fix: true },
    );
    expect(result.data.fixesApplied?.count).toBe(1);
    const after = await readFile(file, "utf8");
    expect(after).toContain(macro);
    expect(after).toContain("Rel(plain, plain_repo");
    expect(result.data.violations.map((v) => v.target)).toEqual(["orders"]);
  });
});

describe("check --fix — systems and containers with nested elements", () => {
  const fixed = async (
    name: string,
    text: string,
    rules: AactConfig["rules"],
  ) => {
    const file = await source(name, text);
    const type = name.endsWith(".puml") ? "plantuml" : "structurizr";
    const result = await executeCheck(
      { source: { type, path: file }, rules },
      { fix: true },
    );
    return {
      text: await readFile(file, "utf8"),
      skipped: (result.diagnostics ?? [])
        .filter((d) => d.kind === "fix.skipped")
        .map((d) => d.message),
    };
  };

  it("applies a fix that changes a relations-not-detailed hint", async () => {
    const { text } = await fixed(
      "a.puml",
      `System_Boundary(shop, "Shop") {
  Container_Boundary(api, "API") {
    Component(ctrl, "Controller")
  }
  Container(repo, "Repo", $tags="repo")
  Boundary(store, "Store") {
    ContainerDb(shop_db, "Shop DB")
  }
}
Rel(repo, shop_db, "reads", "SQL")
Rel(api, store, "reads", "SQL")
Rel(ctrl, shop_db, "reads", "SQL")
`,
      { crud: true },
    );
    expect(text).toContain("Rel(ctrl, repo,");
    expect(text).toContain('Rel(api, store, "reads", "SQL")');
  });

  it("points at an ACL drawn with its components instead of adding one", async () => {
    const before = `Container(orders, "Orders")
Container_Boundary(crm_acl, "CRM ACL", $tags="acl") {
  Component(client, "Client")
}
System_Ext(crm, "CRM")
Rel(orders, crm, "x")
Rel(client, crm, "calls", "HTTPS")
`;
    const { text, skipped } = await fixed("b.puml", before, { acl: true });
    expect(text).toContain(before);
    expect(skipped).toEqual([
      expect.stringContaining('"crm_acl" already fronts crm'),
    ]);
  });

  it("does not declare an ACL under the name of a boundary", async () => {
    const { text, skipped } = await fixed(
      "c.puml",
      `Container(orders, "Orders")
System_Boundary(crm_acl, "Something else") {
  Container(x, "X")
}
System_Ext(crm, "CRM")
Rel(orders, crm, "x")
`,
      { acl: { tag: "adapter", namePatterns: [] } },
    );
    expect(text.match(/crm_acl/g)).toHaveLength(1);
    expect(skipped).toEqual([expect.stringContaining("already exists")]);
  });

  it("says so when the external system has containers", async () => {
    const { skipped } = await fixed(
      "d.dsl",
      `workspace {
  model {
    crm = softwareSystem "CRM" "" "External" {
      web = container "Web"
    }
    orders = softwareSystem "Orders"
    orders -> crm "Syncs"
  }
}
`,
      { acl: true },
    );
    expect(skipped).toEqual([expect.stringContaining("skipping orders → crm")]);
  });

  it("declares a new ACL next to the container, not inside another", async () => {
    const { text } = await fixed(
      "e.dsl",
      `workspace {
  model {
    crm = softwareSystem "CRM" "" "External"
    shop = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Controller"
      }
      web = container "Web"
    }
    ctl -> crm "Reads"
    web -> crm "Reads"
  }
}
`,
      { acl: true },
    );
    expect(text).toContain('      crm_acl = container "CRM ACL"');
    expect(text).toContain("ctl -> crm_acl");
    expect(text).toContain("web -> crm_acl");
  });

  it("reuses an ACL although the provider calls the service back", async () => {
    const { text, skipped } = await fixed(
      "i.puml",
      `Container(a, "A")
Container(pay, "Pay", $tags="acl")
System_Ext(stripe, "Stripe")
Rel(pay, stripe, "pays")
Rel(stripe, a, "webhook")
Rel(pay, a, "events", $tags="async")
Rel(a, stripe, "refunds")
`,
      { acl: true, acyclic: true },
    );
    expect(skipped).toEqual([]);
    expect(text).toContain('Rel(a, pay, "refunds")');
  });

  it("gives one name to one new repo only", async () => {
    const { text } = await fixed(
      "j.puml",
      `Container(a, "A")
Container(b, "B")
ContainerDb(orders_db, "O")
ContainerDb(orders_database, "O2")
Rel(a, orders_db, "x")
Rel(b, orders_database, "x")
`,
      { crud: true },
    );
    expect(text.match(/Container\(orders_repo/g)).toHaveLength(1);
    expect(text).toContain('Rel(b, orders_database, "x")');
  });

  it("writes one relation from the ACL for callers that want the same", async () => {
    const { text } = await fixed(
      "n.dsl",
      `workspace {
  model {
    stripe = softwareSystem "Stripe" "" "External"
    shop = softwareSystem "Shop" {
      a = container "A"
      b = container "B"
      c = container "C"
      d = container "D"
    }
    a -> stripe "Pays" "HTTPS"
    b -> stripe "Pays" "HTTPS"
    c -> stripe "Pays" "gRPC"
    d -> stripe "Refunds"
  }
}
`,
      { acl: true },
    );
    const onward = text.match(/stripe_acl -> stripe .*/g);
    expect(onward).toEqual([
      'stripe_acl -> stripe "Pays" "HTTPS"',
      'stripe_acl -> stripe "Pays (gRPC)" "gRPC"',
      'stripe_acl -> stripe "Refunds"',
    ]);
    expect(text.match(/[abcd] -> stripe_acl/g)).toHaveLength(4);
  });

  it.each([{ crud: true }, { dbPerService: true }])(
    "does not repeat a relation the caller already has: %o",
    async (rules) => {
      const { text } = await fixed(
        "o.dsl",
        `workspace {
  model {
    shop = softwareSystem "Shop" {
      api = container "API"
      orders_repo = container "Repo" "" "" "repo"
      db = container "DB" "" "PostgreSQL"
    }
    api -> orders_repo "Reads"
    api -> db "Reads" "SQL"
    orders_repo -> db "Reads" "SQL"
  }
}
`,
        rules,
      );
      expect(text.match(/api -> orders_repo "Reads"/g)).toHaveLength(1);
      expect(text).not.toContain("api -> db");
    },
  );

  it("keeps a new repo together with every fix that calls it", async () => {
    // The ACL and the repo both go right after `storage`; one has to wait,
    // and whoever calls the repo waits with it.
    const { text, skipped } = await fixed(
      "k.puml",
      `System_Ext(billing, "Billing")
Container(a, "A")
Container(b, "B")
ContainerDb(journal, "Journal")
ContainerDb(aggregate_storage, "Storage")
Rel(a, journal, "stores")
Rel(a, aggregate_storage, "updates")
Rel(b, aggregate_storage, "recomputes")
Rel(aggregate_storage, billing, "provides")
`,
      { acl: true, crud: true },
    );
    expect(text).toContain("billing_acl");
    const declares = text.includes("Container(aggregate_storage_repo");
    expect(/Rel\([ab], aggregate_storage_repo/.test(text)).toBe(declares);
    expect(skipped).toEqual([]);
  });

  it.each([
    ["a name with spaces", "Service 1 Database"],
    ["a name that looks like an identifier", "Database"],
  ])("does not refer to an element without one: %s", async (_, label) => {
    const dsl = `workspace {
  model {
    shop = softwareSystem "Shop" {
      api = container "API"
      container "${label}" {
        api -> this "Reads"
      }
    }
  }
}
`;
    const { text, skipped } = await fixed("l.dsl", dsl, { crud: true });
    expect(text).toBe(dsl);
    expect(skipped).toEqual([
      expect.stringContaining(`"${label}" is declared without an identifier`),
    ]);
  });

  it.each(["api -> db", "db -> api", "1: api -> db"])(
    "does not take away a relation a dynamic view shows: %s",
    async (step) => {
      const dsl = `workspace {
  model {
    shop = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Controller"
      }
      web = container "Web"
      db = container "DB" "" "PostgreSQL"
      logs = container "Logs" "" "PostgreSQL"
    }
    ctl -> db "Reads"
    web -> logs "Writes"
  }
  views {
    # dynamic shop { web -> logs }
    dynamic shop "Sign in" "How {it} works" {
      ${step} "select -> from"
    }
  }
}
`;
      const { text, skipped } = await fixed("m.dsl", dsl, { crud: true });
      expect(text).toContain('ctl -> db "Reads"');
      expect(text).toContain('web -> logs_repo "Writes"');
      expect(skipped).toEqual([
        expect.stringContaining('a dynamic view shows "ctl -> db"'),
      ]);
    },
  );

  it("puts an ACL shared by two containers next to them", async () => {
    const { text } = await fixed(
      "h.dsl",
      `workspace {
  model {
    crm = softwareSystem "CRM" "" "External"
    shop = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Controller"
      }
      web = container "Web" {
        page = component "Page"
      }
    }
    api -> web "Renders"
    ctl -> crm "Reads"
    page -> crm "Reads"
  }
}
`,
      { acl: true, acyclic: true },
    );
    expect(text).toContain('\n      crm_acl = container "CRM ACL"');
    expect(text).toContain("ctl -> crm_acl");
    expect(text).toContain("page -> crm_acl");
    expect(text.indexOf("crm_acl =")).toBeLessThan(
      text.indexOf("ctl -> crm_acl"),
    );
  });

  it.each([
    ["one that calls the system", 'Rel(crm_acl, crm, "calls")\n'],
    ["one known by its name", ""],
  ])("does not close a cycle through an ACL — %s", async (_, calls) => {
    const { text, skipped } = await fixed(
      "f.puml",
      `Container(orders, "Orders")
Container(crm_acl, "CRM ACL", $tags="acl")
System_Ext(crm, "CRM")
Rel(orders, crm, "x")
Rel(crm_acl, orders, "notifies")
${calls}`,
      { acl: true },
    );
    expect(text).toContain('Rel(orders, crm, "x")');
    expect(skipped).toEqual([
      expect.stringContaining("would create a dependency cycle"),
    ]);
  });

  it("does not close a cycle through the container around a repo", async () => {
    const { text, skipped } = await fixed(
      "g.puml",
      `Container(web, "Web")
Container_Boundary(core, "Core") {
  Component(core_repo, "Repo", $tags="repo")
}
ContainerDb(core_db, "DB")
Rel(core, web, "notifies")
Rel(core_repo, core_db, "SQL")
Rel(web, core_db, "SQL")
`,
      { crud: true },
    );
    expect(text).toContain('Rel(web, core_db, "SQL")');
    expect(skipped).toEqual([
      expect.stringContaining("would create a dependency cycle"),
    ]);
  });
});
