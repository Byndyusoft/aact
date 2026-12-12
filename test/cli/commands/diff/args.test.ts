import fs from "node:fs/promises";
import os from "node:os";

import { runCommand } from "citty";
import path from "pathe";

import { diff } from "../../../../src/cli/commands/diff";

// Goes through citty's real argument parsing — citty folds `--no-foo`
// into `foo: false`, so a flag declared as `"no-rename-detection"` was
// never set. Calling the executor directly would not have caught that.

let workDir: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;

beforeEach(async () => {
  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-diff-args-"));
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
});

afterEach(async () => {
  await fs.rm(workDir, { recursive: true, force: true });
});

const puml = (id: string): string => `@startuml
Container(${id}, "Orders Service", "Go", "Takes and tracks customer orders")
Container(billing, "Billing", "Go")
Rel(${id}, billing, "charges", "HTTP")
@enduml
`;

const runDiff = async (
  extra: readonly string[],
): Promise<{ action: string }[]> => {
  const base = path.join(workDir, "base.puml");
  const curr = path.join(workDir, "curr.puml");
  await fs.writeFile(base, puml("orders_service"));
  await fs.writeFile(curr, puml("orders_svc"));
  await runCommand(diff, { rawArgs: [base, curr, "--json", ...extra] });
  const out = stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
  const env = JSON.parse(out) as {
    data: { changes: { entity: string; action: string }[] };
  };
  return env.data.changes.filter((c) => c.entity === "element");
};

describe("aact diff — rename detection flag", () => {
  it("detects the rename by default", async () => {
    const changes = await runDiff([]);
    expect(changes.map((c) => c.action)).toEqual(["renamed"]);
  });

  it("--no-rename-detection reports add + remove instead", async () => {
    const changes = await runDiff(["--no-rename-detection"]);
    expect(changes.map((c) => c.action).toSorted()).toEqual([
      "added",
      "removed",
    ]);
  });
});

describe("aact diff — configured source options reach the baseline", () => {
  const COMPOSE = `services:
  order-service:
    image: acme/order:1
    depends_on: [order-db]
  order-db:
    image: postgres:16
`;

  const runConfigured = async (
    baselineName: string,
  ): Promise<{ exitCode: number; actions: string[] }> => {
    const configPath = path.join(workDir, "aact.config.ts");
    await fs.writeFile(path.join(workDir, "compose.yml"), COMPOSE);
    await fs.mkdir(path.join(workDir, "base"));
    await fs.writeFile(path.join(workDir, "base", baselineName), COMPOSE);
    await fs.writeFile(
      configPath,
      `export default { source: { path: "./compose.yml", type: "compose", options: { naming: "kebab-to-camel" } } };\n`,
    );
    await runCommand(diff, {
      rawArgs: [
        path.join(workDir, "base", baselineName),
        "--config",
        configPath,
        "--json",
      ],
    });
    const out = stdoutSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join("");
    const env = JSON.parse(out) as {
      exitCode: number;
      data: { changes: { entity: string; action: string }[] };
    };
    return {
      exitCode: env.exitCode,
      actions: env.data.changes
        .filter((c) => c.entity === "element")
        .map((c) => c.action),
    };
  };

  it("an unchanged compose file does not diff against itself", async () => {
    const result = await runConfigured("compose.yml");
    expect(result.actions).toEqual([]);
    expect(result.exitCode).toBe(0);
  });

  it("uses the configured type for a baseline the path cannot classify", async () => {
    const result = await runConfigured("snapshot.yml");
    expect(result.actions).toEqual([]);
    expect(result.exitCode).toBe(0);
  });
});

describe("aact diff — bounded rename detection", () => {
  it("surfaces the limit as an info diagnostic", async () => {
    // 501 × 501 renamed Containers exceed the 250 000-pair default budget.
    const model = (prefix: string): string =>
      `@startuml\n${Array.from(
        { length: 501 },
        (_, i) => `Container(${prefix}${i}, "Service ${i}", "Go")`,
      ).join("\n")}\n@enduml\n`;
    const base = path.join(workDir, "base.puml");
    const curr = path.join(workDir, "curr.puml");
    await fs.writeFile(base, model("old"));
    await fs.writeFile(curr, model("new"));
    await runCommand(diff, { rawArgs: [base, curr, "--json"] });
    const out = stdoutSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join("");
    const env = JSON.parse(out) as {
      diagnostics: { kind: string; severity: string }[];
      data: { summary: { byAction: { renamed: number } } };
    };
    expect(env.data.summary.byAction.renamed).toBe(501);
    expect(env.diagnostics).toEqual([
      expect.objectContaining({
        kind: "diff.renameDetectionLimited",
        severity: "info",
      }),
    ]);
  });
});

describe("aact diff — loader warnings", () => {
  it("reports each side's loader warnings as diagnostics", async () => {
    const base = path.join(workDir, "compose.yml");
    const curr = path.join(workDir, "curr", "compose.yml");
    await fs.mkdir(path.dirname(curr));
    await fs.writeFile(
      base,
      "include:\n  - missing.yml\nservices:\n  api:\n    image: nginx\n",
    );
    await fs.writeFile(curr, "services:\n  api:\n    image: nginx\n");
    await runCommand(diff, { rawArgs: [base, curr, "--json"] });
    const out = stdoutSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .join("");
    const env = JSON.parse(out) as {
      diagnostics: { kind: string; context?: Record<string, string> }[];
    };
    const warning = env.diagnostics.find(
      (d) => d.kind === "model.loaderWarning",
    );
    expect(warning?.context?.side).toBe(base);
  });
});
