import { defineCommand } from "citty";

import {
  handleStdoutError,
  resolveCommandPath,
  runCli,
} from "../../src/cli/main";

let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  exitSpy = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
});

afterEach(() => {
  process.stdout.removeListener("error", handleStdoutError);
});

const stdout = (): string =>
  stdoutSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");
const stderr = (): string =>
  stderrSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("");

const ran = vi.fn();

const explain = defineCommand({
  meta: { name: "explain", description: "Explain a rule" },
  args: {
    json: { type: "boolean" },
    name: { type: "positional", required: true, description: "Rule" },
  },
  run: () => {
    ran();
  },
});

const root = defineCommand({
  meta: { name: "aact", version: "9.9.9", description: "root" },
  subCommands: {
    rule: defineCommand({
      meta: { name: "rule" },
      subCommands: { explain },
    }),
    boom: defineCommand({
      meta: { name: "boom" },
      run: () => {
        throw new Error("internal kaboom");
      },
    }),
  },
});

interface Envelope {
  command: string;
  exitCode: number;
  data: null;
  diagnostics: { kind: string; message: string; context?: object }[];
}

describe("runCli — usage errors", () => {
  it("missing required argument with --json → exit 2 + cli.usage envelope, no usage text", async () => {
    await runCli(root, ["rule", "explain", "--json"]);

    const env = JSON.parse(stdout()) as Envelope;
    expect(env.command).toBe("rule explain");
    expect(env.exitCode).toBe(2);
    expect(env.diagnostics[0]).toMatchObject({
      kind: "cli.usage",
      message: "Missing required positional argument: NAME",
      context: { code: "EARG" },
    });
    expect(stdout()).not.toContain("USAGE");
    expect(exitSpy).toHaveBeenCalledWith(2);
    expect(ran).not.toHaveBeenCalled();
  });

  it("unknown subcommand with --json → plain-text message in the envelope", async () => {
    await runCli(root, ["bogus", "--json"]);

    const env = JSON.parse(stdout()) as Envelope;
    expect(env.command).toBe("aact");
    expect(env.diagnostics[0].message).toBe("Unknown command bogus");
    // citty colours the name; the envelope must not carry ANSI escapes.
    // eslint-disable-next-line no-control-regex
    expect(env.diagnostics[0].message).not.toMatch(/\u001B\[/);
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("--sarif → SARIF error log with a cli.usage notification", async () => {
    await runCli(root, ["rule", "explain", "--sarif"]);

    const log = JSON.parse(stdout()) as {
      runs: {
        invocations: {
          toolExecutionNotifications: { descriptor: { id: string } }[];
        }[];
      }[];
    };
    expect(
      log.runs[0].invocations[0].toolExecutionNotifications[0].descriptor.id,
    ).toBe("cli.usage");
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("text mode → usage and message on stderr, stdout untouched, exit 2", async () => {
    await runCli(root, ["rule", "explain"]);

    expect(stdout()).toBe("");
    expect(stderr()).toContain("USAGE");
    expect(stderr()).toContain("Missing required positional argument: NAME");
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("an unexpected throw from a command is a tool error (exit 2)", async () => {
    await runCli(root, ["boom"]);

    expect(stderr()).toContain("internal kaboom");
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it("stringifies a non-Error throw", async () => {
    const thrower = defineCommand({
      meta: { name: "x" },
      run: () => {
        // eslint-disable-next-line @typescript-eslint/only-throw-error
        throw "plain";
      },
    });
    await runCli(thrower, []);
    expect(stderr()).toContain("plain");
    expect(exitSpy).toHaveBeenCalledWith(2);
  });
});

describe("runCli — help, version, dispatch", () => {
  it("--help prints the resolved subcommand's usage on stdout, exit 0", async () => {
    await runCli(root, ["rule", "explain", "--help"]);

    expect(stdout()).toContain("Explain a rule");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("--help has no ANSI escapes when stdout is not a terminal", async () => {
    const isTTY = process.stdout.isTTY;
    process.stdout.isTTY = false;
    try {
      await runCli(root, ["rule", "explain", "--help"]);
    } finally {
      process.stdout.isTTY = isTTY;
    }
    // eslint-disable-next-line no-control-regex -- asserting the absence of ESC
    expect(stdout()).not.toMatch(/\u001B\[/);
  });

  it("resolves lazily loaded subcommands", async () => {
    ran.mockClear();
    const lazy = defineCommand({
      meta: { name: "aact" },
      subCommands: { explain: () => Promise.resolve(explain) },
    });
    await runCli(lazy, ["explain", "acyclic", "--json"]);
    expect(ran).toHaveBeenCalledOnce();
  });

  it("--version prints the root version", async () => {
    await runCli(root, ["--version"]);

    expect(stdout()).toBe("9.9.9\n");
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("--version without a declared version prints unknown", async () => {
    await runCli(defineCommand({ meta: { name: "x" }, run: () => {} }), ["-v"]);
    expect(stdout()).toBe("unknown\n");
  });

  it("dispatches to the subcommand", async () => {
    ran.mockClear();
    await runCli(root, ["rule", "explain", "crud"]);
    expect(ran).toHaveBeenCalledOnce();
  });

  it("defaults rawArgs to process.argv", async () => {
    const original = process.argv;
    process.argv = ["node", "aact", "--version"];
    try {
      await runCli(root);
    } finally {
      process.argv = original;
    }
    expect(stdout()).toBe("9.9.9\n");
  });
});

describe("resolveCommandPath", () => {
  it("walks positional tokens through subCommands, skipping flags", async () => {
    const resolved = await resolveCommandPath(root, [
      "--json",
      "rule",
      "explain",
      "crud",
    ]);
    expect(resolved.name).toBe("rule explain");
    expect(resolved.cmd).toBe(explain);
    expect(resolved.parent).toBeDefined();
  });

  it("stays at the root for an unknown name", async () => {
    const resolved = await resolveCommandPath(root, ["nope"]);
    expect(resolved.name).toBe("aact");
    expect(resolved.cmd).toBe(root);
    expect(resolved.parent).toBeUndefined();
  });

  it("resolves lazily-defined subcommands", async () => {
    const lazy = defineCommand({
      meta: { name: "lazy" },
      subCommands: () => ({ inner: () => Promise.resolve(explain) }),
    });
    const resolved = await resolveCommandPath(lazy, ["inner"]);
    expect(resolved.name).toBe("inner");
  });
});

describe("handleStdoutError — EPIPE", () => {
  const errno = (code: string): NodeJS.ErrnoException =>
    Object.assign(new Error(code), { code });

  it("swallows EPIPE (reader closed the pipe) and later destroyed-stream errors", () => {
    expect(() => handleStdoutError(errno("EPIPE"))).not.toThrow();
    expect(() =>
      handleStdoutError(errno("ERR_STREAM_DESTROYED")),
    ).not.toThrow();
  });

  it("rethrows any other stream error", () => {
    expect(() => handleStdoutError(errno("EIO"))).toThrow("EIO");
  });
});

describe("runCli — unknown flags", () => {
  const fixCmd = defineCommand({
    meta: { name: "fix" },
    args: {
      "dry-run": { type: "boolean" },
      renameThreshold: { type: "string" },
      open: { type: "boolean", default: true },
      output: { type: "string", alias: "o" },
      json: { type: "boolean" },
      source: { type: "positional", required: false },
    },
    run: () => {
      ran();
    },
  });
  const app = defineCommand({
    meta: { name: "aact" },
    subCommands: { fix: fixCmd },
  });

  beforeEach(() => ran.mockClear());

  it("rejects a misspelt flag before the command runs (exit 2)", async () => {
    await runCli(app, ["fix", "--dryrun", "--json"]);
    const env = JSON.parse(stdout()) as Envelope;
    expect(env.diagnostics[0]).toMatchObject({
      kind: "cli.usage",
      message: "Unknown option `--dryrun`",
      context: { code: "EARG_UNKNOWN" },
    });
    expect(ran).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);
  });

  it.each([
    [["fix", "--dry-run"]],
    [["fix", "--rename-threshold", "0.5"]],
    [["fix", "--renameThreshold=0.5"]],
    [["fix", "--no-open"]],
    [["fix", "-o", "out"]],
    [["fix", "-"]],
    [["fix", "--no-color"]],
    [["fix", "--sarif"]],
    [["fix", "--", "--not-a-flag"]],
  ])("accepts %j", async (args) => {
    await runCli(app, args);
    expect(ran).toHaveBeenCalledOnce();
    expect(stderr()).not.toContain("Unknown option");
  });
});
