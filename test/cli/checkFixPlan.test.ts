import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fc, test } from "@fast-check/vitest";

import type { CheckData } from "../../src/cli/commands/check";
import { executeCheck, renderCheckText } from "../../src/cli/commands/check";
import { buildEnvelope } from "../../src/cli/output";
import type { AactConfig } from "../../src/config";
import { load as loadPlantuml } from "../../src/formats/plantuml/load";
import { load as loadStructurizr } from "../../src/formats/structurizr/load";
import type { RuleDefinition } from "../../src/rules/types";
import { stripAnsi } from "../helpers/stripAnsi";

// Hundreds of files written and read: slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

// `--dry-run` has to say what `--fix` then does.

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-fix-plan-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const render = (data: CheckData): string => {
  let out = "";
  const sink = {
    write: (chunk: string) => (out += chunk),
  } as unknown as NodeJS.WritableStream;
  const meta = { durationMs: 1, configPath: null, source: null };
  renderCheckText(
    buildEnvelope({ command: "check", exitCode: 1, data, meta }),
    sink,
    "human",
  );
  return stripAnsi(out);
};

/** The plan for `text`, then what `--fix` makes of the same file. */
const planAndFix = async (
  text: string,
  rules: AactConfig["rules"],
  {
    name = "a.puml",
    customRules,
  }: Pick<AactConfig, "customRules"> & {
    name?: string;
  } = {},
) => {
  const file = path.join(dir, name);
  await fs.writeFile(file, text);
  const type = name.endsWith(".puml") ? "plantuml" : "structurizr";
  const config: AactConfig = {
    source: { type, path: file },
    rules,
    customRules,
  };
  const { data, diagnostics } = await executeCheck(config, { "dry-run": true });
  expect(await fs.readFile(file, "utf8")).toBe(text);
  expect(await fs.readdir(dir)).toEqual([name]);
  return {
    data,
    diagnostics,
    out: render(data),
    fix: async () => {
      const result = await executeCheck(config, { fix: true });
      return { ...result.data, text: await fs.readFile(file, "utf8") };
    },
  };
};

const puml = (body: string): string => `@startuml\n${body}\n@enduml\n`;

describe("--dry-run counts what --fix resolves", () => {
  it("a violation of the same rule that has no fix", async () => {
    const { data, out, fix } = await planAndFix(
      puml(`Container(users_repo, "Users Repo", $tags="repo")
Container(mailer, "Mailer")
Container(orders, "Orders")
ContainerDb(orders_db, "Orders DB")
Rel(users_repo, mailer, "notifies")
Rel(orders, orders_db, "reads")`),
      { crud: true },
    );
    expect(data.fixPlan).toMatchObject({ result: "applied", introduced: [] });
    expect(out).toContain("2 violations · 1 fixable · 1 manual");
    const [orders, repo] = ["orders: directly", "users_repo: repo"].map(
      (v) => out.slice(out.indexOf(v)).split("     → ")[1],
    );
    expect(orders).toContain("would Route orders → orders_db");
    expect(repo).toContain("no autofix");
    expect((await fix()).fixesApplied?.resolved).toBe(1);
  });

  it("a violation that only changes", async () => {
    // `b` is in another context without an API of its own: held back.
    const { data, out, fix } = await planAndFix(
      puml(`System_Boundary(shop, "Shop") {
  Container(a, "A")
  Container(orders_repo, "Orders Repo", $tags="repo")
  ContainerDb(orders_db, "Orders DB")
}
System_Boundary(crm, "CRM") {
  Container(b, "B")
}
Rel(orders_repo, orders_db, "saves")
Rel(a, orders_db, "reads")
Rel(b, orders_db, "reads")
Rel(a, b, "asks")`),
      { dbPerService: true },
    );
    const now = "shared between b, orders_repo";
    expect(data.fixPlan?.violations).toEqual([
      { outcome: "changed", message: expect.stringContaining(now) },
    ]);
    expect(out).toContain("would Redirect access to orders_db");
    expect(out).toContain(`stays after --fix, changed: ${now}`);
    expect(out).toContain("1 violation · 1 manual");
    expect(out).toContain("run --fix to apply");
    const fixed = await fix();
    expect(fixed.fixesApplied?.resolved).toBe(0);
    expect(fixed.violations[0].message).toContain(now);
  });

  it("one that another rule's fix resolves, or does not", async () => {
    // dbPerService shares the edit of orders_db with crud, not that of
    // mail_db: two repos own it.
    const { out, fix } = await planAndFix(
      puml(`Container(orders, "Orders")
Container(orders_repo, "Orders Repo", $tags="repo")
ContainerDb(orders_db, "Orders DB")
Container(mail_repo, "Mail Repo", $tags="repo")
Container(news_repo, "News Repo", $tags="repo")
ContainerDb(mail_db, "Mail DB")
Rel(orders_repo, orders_db, "saves")
Rel(orders, orders_db, "reads")
Rel(mail_repo, mail_db, "saves")
Rel(news_repo, mail_db, "saves")`),
      { crud: true, dbPerService: true },
    );
    expect(out.match(/resolved together with crud fix/g)).toHaveLength(1);
    expect(out).toContain("3 violations · 2 fixable · 1 manual");
    expect((await fix()).fixesApplied?.resolved).toBe(2);
  });

  it("a fix that has to wait for the next run is no manual work", async () => {
    // The ACL and the repo both go after orders_db.
    const { data, out, fix } = await planAndFix(
      puml(`Container(web, "Web")
Container(users_repo, "Users Repo", $tags="repo")
ContainerDb(orders_db, "Orders DB")
System_Ext(dwh, "Warehouse")
Rel(web, orders_db, "reads")
Rel(users_repo, web, "asks")
Rel(orders_db, dwh, "replicates")`),
      { acl: true, crud: true },
    );
    expect(data.fixPlan?.skipped).toHaveLength(1);
    const [web, repo] = ["web: directly", "users_repo: repo"].map(
      (v) => out.slice(out.indexOf(v)).split(/ {2}error {2}|╭/)[0],
    );
    expect(web).toContain("would be skipped: overlaps another edit");
    expect(web).toContain("run --fix a second time for this one");
    // Same rule, but no fix is about it.
    expect(repo).toContain("no autofix");
    expect(out).toContain(
      "3 violations · 1 fixable · 1 on a second run · 1 manual",
    );
    await fix();
    const second = (await fix()).fixesApplied;
    expect(second).toMatchObject({ resolved: 1, remaining: 1 });
  });

  it("what the fix causes, and rules without a fix of their own", async () => {
    const { data, out, fix } = await planAndFix(
      puml(`Container(web, "Web")
System_Ext(bank, "Bank")
Rel(web, bank, "pays", "HTTPS")`),
      { acl: true, apiGateway: true },
    );
    expect(data.fixPlan?.introduced).toEqual([
      expect.objectContaining({ ruleId: "apiGateway", target: "bank_acl" }),
    ]);
    expect(out).toContain("New after --fix:");
    expect(out).toContain(" · 1 new");
    expect((await fix()).fixesApplied).toMatchObject({ introduced: 1 });
  });
});

/** Reports every element whose label starts with "bad". */
const noBad = (
  rename: (label: string) => string,
  extra: Partial<RuleDefinition> = {},
): RuleDefinition => ({
  name: "noBad",
  description: "no bad names",
  check: (model) =>
    Object.values(model.elements)
      .filter((e) => e.label.startsWith("bad"))
      .flatMap((e) =>
        e.label.split("+").map((message) => ({
          target: e.name,
          targetKind: "element" as const,
          message,
        })),
      ),
  fix: ({ model, violations }) =>
    [...new Set(violations.map((v) => v.target))].map((name) => ({
      ruleId: "noBad",
      description: `rename ${name}`,
      edits: [
        {
          kind: "replace",
          range: model.elements[name].sourceLocation!,
          content: `Container(${name}, ${rename(model.elements[name].label)})`,
        },
      ],
    })),
  ...extra,
});

describe("--dry-run with a custom rule", () => {
  const source = puml('Container(a, "bad+x+y")');
  const plan = (rule: RuleDefinition) =>
    planAndFix(source, { noBad: true }, { customRules: [rule] });

  it("tells the violations of one element apart", async () => {
    const { data, out, fix } = await plan(noBad(() => '"bad+y"'));
    expect(data.fixPlan?.violations).toEqual([
      { outcome: "unchanged" },
      { outcome: "resolved" },
      { outcome: "unchanged" },
    ]);
    expect(out).toContain("3 violations · 1 fixable · 2 manual");
    expect((await fix()).fixesApplied?.resolved).toBe(1);
  });

  it("shows a fix that resolves nothing", async () => {
    const { out } = await plan(noBad((label) => `"${label}"`));
    expect(out).toContain("would rename a");
    expect(out).toContain("3 violations · 3 manual");
    expect(out).not.toContain("run --fix");
  });

  it.each([
    ["does not load", noBad(() => '"A", (')],
    ["loses a relation", noBad(() => '"A")\nRel(a, nobody, "x"')],
    [
      "makes the rule throw",
      noBad(() => '"A"', {
        check: (model) => {
          if (model.elements.a.label === "A") throw new Error("boom");
          return [{ target: "a", targetKind: "element", message: "bad" }];
        },
      }),
    ],
  ])("a plan that %s is not fixable", async (_, rule) => {
    const { data, out, diagnostics, fix } = await plan(rule);
    expect(data.fixPlan?.result).toBe("rolledBack");
    expect(out).toContain("--fix would fail on this plan");
    expect(out).not.toContain("fixable");
    expect(diagnostics?.map((d) => d.kind)).toContain("fix.rolledBack");
    await expect(fix()).rejects.toThrow();
    expect(await fs.readFile(path.join(dir, "a.puml"), "utf8")).toBe(source);
  });

  it("says which fix would be skipped", async () => {
    const rename = noBad(() => '"A"');
    const second: RuleDefinition = {
      ...rename,
      name: "alsoBad",
      fix: (ctx) =>
        noBad(() => '"B"').fix!(ctx).map((f) => ({ ...f, ruleId: "alsoBad" })),
    };
    const { data, out } = await planAndFix(
      source,
      { noBad: true, alsoBad: true },
      { customRules: [rename, second] },
    );
    expect(data.fixPlan?.skipped).toEqual([1]);
    expect(out).toContain("(would be skipped: overlaps another edit)");
  });
});

it("--dry-run claims nothing without a plan", async () => {
  const { data } = await planAndFix(
    puml(`Container(a, "A")
Container(b, "B")
ContainerDb(db, "DB")
Rel(a, db, "reads")
Rel(b, db, "reads")`),
    { crud: true },
  );
  const out = render({ ...data, fixPlan: undefined });
  expect(out).toContain("may be covered by the crud fix above");
  expect(out).toContain("2 violations · 2 fixes planned");
  expect(out).not.toContain("fixable");
});

// Random architectures, in both formats: two systems, people and external
// systems, every role the fixes look at, relations of any direction.
const KINDS = ["svc", "repo", "relay", "acl", "db", "person", "ext"] as const;
const model = fc
  .record({
    nodes: fc.array(
      fc.record({
        kind: fc.constantFrom(...KINDS, "svc", "db"),
        system: fc.integer({ min: 0, max: 2 }),
      }),
      { minLength: 3, maxLength: 9 },
    ),
    ends: fc.array(fc.tuple(fc.nat(8), fc.nat(8), fc.boolean()), {
      minLength: 2,
      maxLength: 14,
    }),
    includeAsync: fc.boolean(),
  })
  .map(({ nodes, ends, includeAsync }) => ({
    includeAsync,
    nodes: nodes.map(({ kind, system }, i) => ({
      kind,
      id: kind === "db" ? `n${i}_db` : `n${i}`,
      // People and external systems are outside in Structurizr.
      system: ["person", "ext"].includes(kind) ? 0 : system,
    })),
    relations: ends
      .map(([from, to, isAsync], i) => ({
        from: from % nodes.length,
        to: to % nodes.length,
        isAsync,
        label: `says${i}.`,
      }))
      .filter(({ from, to }) => from !== to && nodes[from].kind !== "db"),
  }));
type RandomModel = typeof model extends fc.Arbitrary<infer T> ? T : never;
type RandomNode = RandomModel["nodes"][number];

const pumlOf = ({ nodes, relations }: RandomModel): string => {
  const node = ({ kind, id }: RandomNode): string => {
    if (kind === "person") return `Person(${id}, "${id}")`;
    if (kind === "ext") return `System_Ext(${id}, "${id}")`;
    if (kind === "db") return `ContainerDb(${id}, "${id}")`;
    const tags = kind === "svc" ? "" : `, $tags="${kind}"`;
    return `Container(${id}, "${id}"${tags})`;
  };
  const inside = (system: number): string =>
    nodes
      .filter((n) => n.system === system)
      .map((n) => node(n))
      .join("\n");
  return puml(
    [
      inside(0),
      ...[1, 2].map(
        (s) => `System_Boundary(s${s}, "S${s}") {\n${inside(s)}\n}`,
      ),
      ...relations.map(
        (r) =>
          `Rel(${nodes[r.from].id}, ${nodes[r.to].id}, "${r.label}"${r.isAsync ? ', $tags="async"' : ""})`,
      ),
    ].join("\n"),
  );
};

const dslOf = ({ nodes, relations }: RandomModel): string => {
  const node = ({ kind, id }: RandomNode): string => {
    if (kind === "person") return `${id} = person "${id}"`;
    if (kind === "ext") return `${id} = softwareSystem "${id}" "" "External"`;
    if (kind === "db") return `${id} = container "${id}" "" "PostgreSQL"`;
    return `${id} = container "${id}" "" "" "${kind}"`;
  };
  const outside = (kind: string): boolean => ["person", "ext"].includes(kind);
  return `workspace {
  model {
${nodes
  .filter((n) => outside(n.kind))
  .map((n) => `    ${node(n)}`)
  .join("\n")}
${[0, 1, 2]
  .map(
    (s) =>
      `    s${s} = softwareSystem "S${s}" {\n${nodes
        .filter((n) => !outside(n.kind) && n.system === s)
        .map((n) => `      ${node(n)}`)
        .join("\n")}\n    }`,
  )
  .join("\n")}
${relations.map((r) => `    ${nodes[r.from].id} -> ${nodes[r.to].id} "${r.label}"${r.isAsync ? ' "" "async"' : ""}`).join("\n")}
  }
}
`;
};

describe.each([
  ["a.puml", pumlOf, loadPlantuml],
  ["w.dsl", dslOf, loadStructurizr],
] as const)("random models in %s", (name, write, load) => {
  test.prop([model], { numRuns: 150 })(
    "--dry-run foretells --fix, which loses and breaks nothing",
    async (random) => {
      const rules = {
        acl: true,
        crud: true,
        dbPerService: true,
        acyclic: { includeAsync: random.includeAsync },
      };
      const text = write(random);
      const { data, out, fix } = await planAndFix(text, rules, { name });
      const outcomes = data.fixPlan?.violations ?? [];
      const resolved = outcomes.filter((v) => v.outcome === "resolved").length;
      expect(Number(/(\d+) fixable/.exec(out)?.[1] ?? 0)).toBe(resolved);

      const fixed = await fix();
      expect(fixed.fixesApplied?.resolved ?? 0).toBe(resolved);
      expect(fixed.fixesApplied?.introduced ?? 0).toBe(0);
      expect(data.fixPlan?.introduced ?? []).toEqual([]);

      const { model: after } = await load(path.join(dir, name));
      expect(Object.keys(after.elements)).toEqual(
        expect.arrayContaining(random.nodes.map((n) => n.id)),
      );
      const said = Object.values(after.elements)
        .flatMap((e) => e.relations.map((r) => r.description))
        .join("\n");
      for (const { label } of random.relations) expect(said).toContain(label);
    },
  );
});
