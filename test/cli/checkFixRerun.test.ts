import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { consola } from "consola";

import type { CheckData } from "../../src/cli/commands/check";
import { executeCheck, renderCheckText } from "../../src/cli/commands/check";
import type { AactConfig } from "../../src/config";
import type { RuleDefinition, SourceEdit } from "../../src/rules/types";

// `--fix` says "re-run" only when another run does something.

let file: string;

beforeEach(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-fix-rerun-"));
  file = path.join(dir, "a.puml");
});

afterEach(async () => {
  await fs.rm(path.dirname(file), { recursive: true, force: true });
});

const SOURCE = `@startuml
Container(a, "bad A")
Container(b, "bad B")
@enduml
`;

/** Renames "bad" elements; `reach` makes each fix overlap the next. */
const rename = (reach: "own" | "all" | "never"): RuleDefinition => ({
  name: "noBad",
  description: "no bad names",
  check: (model) =>
    Object.values(model.elements)
      .filter((e) => e.label.startsWith("bad"))
      .map((e) => ({
        target: e.name,
        targetKind: "element" as const,
        message: "bad",
      })),
  fix: ({ model, violations }) => {
    const first = model.elements.a.sourceLocation!;
    return violations.flatMap((v) => {
      const { sourceLocation, label } = model.elements[v.target];
      if (reach === "never" && !model.elements.a.label.startsWith("bad"))
        return [];
      const content = `Container(${v.target}, "${label.replace("bad ", "")}")`;
      const edit = {
        kind: "replace" as const,
        range: sourceLocation!,
        content,
      };
      // An edit of `a` that says nothing new, only to be in the way.
      const inTheWay = {
        kind: "replace" as const,
        range: first,
        content: `Container(a, "${model.elements.a.label.replace("bad ", "")}") `,
      };
      return [
        {
          rule: "noBad",
          ruleId: "noBad",
          description: `rename ${v.target}`,
          edits:
            reach === "own" || v.target === "a" ? [edit] : [edit, inTheWay],
        },
      ];
    });
  },
});

const run = async (rule: RuleDefinition, source = SOURCE) => {
  await fs.writeFile(file, source);
  const config = {
    source: { type: "plantuml", path: file },
    customRules: [rule],
    rules: { noBad: true },
  } as unknown as AactConfig;
  const result = await executeCheck(config, { fix: true });
  let text = "";
  renderCheckText(
    { data: result.data } as Parameters<typeof renderCheckText>[0],
    {
      write: (chunk: string) => (text += chunk),
    } as unknown as NodeJS.WritableStream,
    "human",
  );
  const data: CheckData = result.data;
  const conflicts = (result.diagnostics ?? [])
    .filter((d) => d.kind === "fix.editConflict")
    .map((d) => d.message);
  const warnings = (result.diagnostics ?? [])
    .filter((d) => d.kind === "fix.skipped")
    .map((d) => d.message);
  return { applied: data.fixesApplied, conflicts, warnings, text };
};

describe("--fix and another run", () => {
  it("has nothing more to do", async () => {
    const { applied, conflicts, text } = await run(rename("own"));
    expect(applied).toMatchObject({
      count: 2,
      remaining: 0,
      fixableOnRerun: 0,
    });
    expect(conflicts).toEqual([]);
    expect(text).not.toContain("re-run");
  });

  it("counts what another run would fix", async () => {
    const { applied, conflicts, text } = await run(rename("all"));
    expect(applied).toMatchObject({
      count: 1,
      remaining: 1,
      fixableOnRerun: 1,
    });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toContain("Re-run `aact check --fix`");
    expect(text).toContain("1 more fix possible now — re-run --fix");
  });

  it("does not send people in circles", async () => {
    const { applied, conflicts, text } = await run(rename("never"));
    expect(applied).toMatchObject({
      count: 1,
      remaining: 1,
      fixableOnRerun: 0,
    });
    expect(conflicts[0]).toContain("fix it by hand");
    expect(text).not.toContain("re-run");
  });

  it("leaves the hint out when a rule fails on the fixed source", async () => {
    const rule = rename("all");
    let runs = 0;
    const { applied, conflicts } = await run({
      ...rule,
      fix: (context) => {
        if (runs++ > 0) throw new Error("boom");
        return rule.fix!(context);
      },
    });
    expect(applied).toMatchObject({ count: 1, remaining: 1 });
    expect(applied).not.toHaveProperty("fixableOnRerun");
    expect(conflicts[0]).not.toMatch(/re-run|another run/iu);
  });

  it("tells the skipped fixes apart", async () => {
    // `b` waits for `a`; `c` stands in its own way whenever it is planned.
    const own = rename("all");
    const { applied, conflicts, text } = await run(
      {
        ...own,
        fix: (context) =>
          own.fix!(context).map((fix) =>
            fix.description === "rename c"
              ? {
                  ...fix,
                  edits: [
                    ...fix.edits,
                    { ...fix.edits[0], content: "' c" } as SourceEdit,
                  ],
                }
              : fix,
          ),
      },
      SOURCE.replace("@enduml", 'Container(c, "bad C")\n@enduml'),
    );
    expect(applied?.fixableOnRerun).toBe(1);
    expect(applied?.skipped).toMatchObject([
      { description: "rename b", fixableOnRerun: true },
      { description: "rename c", fixableOnRerun: false },
    ]);
    expect(conflicts[0]).toContain("Re-run");
    expect(conflicts[1]).toContain("fix it by hand");
    expect(text).toMatch(/rename b .*re-run/u);
    expect(text).not.toMatch(/rename c .*re-run/u);
  });

  it("has nothing to add when no fix landed", async () => {
    const own = rename("own");
    const { applied, conflicts, text } = await run({
      ...own,
      fix: (context) =>
        own.fix!(context).map((fix) => ({
          ...fix,
          edits: [
            ...fix.edits,
            { ...fix.edits[0], content: "' other" } as SourceEdit,
          ],
        })),
    });
    expect(applied).toMatchObject({ count: 0, fixableOnRerun: 0 });
    for (const conflict of conflicts)
      expect(conflict).toContain("fix it by hand");
    expect(text).not.toContain("--fix");
  });

  it.each([
    ["an edit outside the file", "outside"],
    ["an edit that changes nothing", "same"],
  ])("does not count %s", async (_, mode) => {
    const own = rename("own");
    let runs = 0;
    const { applied, text } = await run({
      ...own,
      fix: (context) => {
        const fixes = own.fix!(context);
        if (runs++ === 0) return fixes.slice(0, 1);
        const { b } = context.model.elements;
        const range = structuredClone(b.sourceLocation!);
        if (mode === "outside")
          Object.assign(range.end, { offset: SOURCE.length * 2 });
        const content = 'Container(b, "bad B")';
        return [
          {
            ...fixes[0],
            edits: [{ kind: "replace" as const, range, content }],
          },
        ];
      },
    });
    expect(applied?.count).toBe(1);
    expect(applied?.fixableOnRerun ?? 0).toBe(0);
    expect(text).not.toContain("re-run");
  });

  it("puts the files back when a rule fails on the fixed source", async () => {
    const own = rename("own");
    let runs = 0;
    await expect(
      run({
        ...own,
        check: (...args) => {
          if (runs++ > 0) throw new Error("boom");
          return own.check(...args);
        },
      }),
    ).rejects.toThrow(/no files changed.*boom/u);
    expect(await fs.readFile(file, "utf8")).toBe(SOURCE);
  });

  it.each([5, 6, 7, 12])(
    "does not take what a check() repeats %d times for a skipped fix",
    async (times) => {
      const own = rename("own");
      const { reporters } = consola.options;
      consola.setReporters([{ log: () => {} }]);
      try {
        const { warnings } = await run({
          ...own,
          check: (...args) => {
            for (let i = 0; i < times; i++) consola.warn("a note");
            return own.check(...args);
          },
          fix: (context) => {
            consola.warn("fix noBad: a reason");
            return own.fix!(context);
          },
        });
        expect(warnings).toEqual([]);
      } finally {
        consola.setReporters(reporters);
      }
    },
  );
});

describe("crud --fix", () => {
  it("tags a repo in front of two databases once", async () => {
    await fs.writeFile(
      file,
      `@startuml
Container(orders_repo, "Orders repo")
Container(api, "API")
ContainerDb(orders_db, "Orders DB")
ContainerDb(users_db, "Users DB")
Rel(orders_repo, orders_db, "x")
Rel(orders_repo, users_db, "x")
Rel(api, orders_db, "x")
Rel(api, users_db, "x")
@enduml
`,
    );
    const { data } = await executeCheck(
      {
        source: { type: "plantuml", path: file },
        rules: { crud: true, dbPerService: true },
      },
      { fix: true },
    );
    expect(data.fixesApplied).toMatchObject({ count: 1, remaining: 0 });
    const text = await fs.readFile(file, "utf8");
    expect(text).toContain(
      'Container(orders_repo, "Orders repo", $tags="repo")',
    );
    expect(text.match(/Rel\(api, /gu)).toHaveLength(1);
  });
});

describe("built-in rules and another run", () => {
  const fix = async (name: string, source: string, rules: string[]) => {
    const target = path.join(path.dirname(file), name);
    await fs.writeFile(target, source);
    const config = {
      source: {
        type: name.endsWith(".dsl") ? "structurizr" : "plantuml",
        path: target,
      },
      rules: Object.fromEntries(rules.map((rule) => [rule, true])),
    } as unknown as AactConfig;
    return () => executeCheck(config, { fix: true });
  };

  it("counts a fix that another rule's identical one carries", async () => {
    const run = await fix(
      "a.dsl",
      `workspace {
  model {
    e1 = softwareSystem "e1" "" "External"
    sys = softwareSystem "Sys" {
      s0 = container "S0"
      s1 = container "S1"
      r0_repo = container "R0"
      d3_db = container "D3" "" "PostgreSQL" "Database"
      d2_db = container "D2" "" "PostgreSQL" "Database"
      d1_db = container "D1" "" "PostgreSQL" "Database"
    }
    r0_repo -> d3_db "uses"
    r0_repo -> d2_db "reads"
    s1 -> d3_db "uses"
    s0 -> d1_db ""
    s0 -> d2_db "reads"
    s0 -> d3_db "reads"
    d1_db -> e1 ""
  }
}
`,
      ["acl", "crud", "dbPerService"],
    );
    const first = (await run()).data.fixesApplied;
    // The first one is planned anew: nothing is said about it.
    expect(first?.skipped?.map((s) => [s.ruleId, s.fixableOnRerun])).toEqual([
      ["crud", undefined],
      ["crud", true],
      ["dbPerService", true],
    ]);
    expect((await run()).data.fixesApplied).toMatchObject({
      count: first?.fixableOnRerun,
      remaining: 0,
    });
  });

  it("promises nothing for a fix the next run does not plan", async () => {
    const run = await fix(
      "b.puml",
      `@startuml
Container_Boundary(b1, "B1") {
  ContainerDb(d2_db, "D2")
}
Container_Boundary(b2, "B2") {
  ContainerDb(d0_db, "D0")
  ContainerDb(d1_db, "D1")
  Container(s0, "S0")
}
Rel(d1_db, d2_db, "reads")
BiRel(d1_db, d0_db, "")
Rel(s0, d0_db, "reads")
@enduml
`,
      ["acl", "crud"],
    );
    const first = (await run()).data.fixesApplied;
    expect(first?.fixableOnRerun).toBe(1);
    expect(first?.skipped).toHaveLength(2);
    expect(first?.skipped?.filter((s) => s.fixableOnRerun)).toHaveLength(1);
  });
});
