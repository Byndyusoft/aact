import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { CheckData } from "../../src/cli/commands/check";
import { executeCheck, renderCheckText } from "../../src/cli/commands/check";
import type { AactConfig } from "../../src/config";
import type { RuleDefinition } from "../../src/rules/types";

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

const run = async (rule: RuleDefinition) => {
  await fs.writeFile(file, SOURCE);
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
  return { applied: data.fixesApplied, conflicts, text };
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
    expect(conflicts[0]).toContain("Re-run");
  });
});
