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
