import { stripVTControlCharacters } from "node:util";

import type { CommandDef } from "citty";
import { renderUsage, runCommand } from "citty";

import type { Reporter } from "./output";
import {
  buildErrorEnvelope,
  flushOutput,
  JsonReporter,
  SarifReporter,
  ToolError,
} from "./output";

/**
 * Entry point around citty. `runMain` would do, except for three parts
 * of aact's contract it breaks:
 *
 *  - usage errors (missing positional, unknown subcommand) exit 1 — the
 *    "violations found" code; aact reserves 2 for every tool error;
 *  - those print ANSI usage to stdout, so `aact rule explain --json`
 *    hands a JSON consumer coloured help text instead of an envelope;
 *  - a reader that closes the pipe early (`aact model --json | head -1`)
 *    crashes the process with an unhandled `EPIPE` stack.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- citty's CommandDef is generic over the args shape; the root accepts any.
type AnyCommand = CommandDef<any>;

const HELP_FLAGS = new Set(["--help", "-h"]);
const VERSION_FLAGS = new Set(["--version", "-v"]);

/** citty does not export `CLIError`; it is recognised by name + code. */
const usageErrorCode = (error: unknown): string | undefined =>
  error instanceof Error &&
  error.name === "CLIError" &&
  typeof (error as { code?: unknown }).code === "string"
    ? (error as unknown as { code: string }).code
    : undefined;

const resolveValue = async <T>(
  value: T | (() => T | Promise<T>) | Promise<T> | undefined,
): Promise<T | undefined> =>
  typeof value === "function"
    ? await (value as () => T | Promise<T>)()
    : await value;

interface ResolvedCommand {
  readonly cmd: AnyCommand;
  readonly parent?: AnyCommand;
  /** Space-joined subcommand path (`rule explain`), `aact` for the root. */
  readonly name: string;
}

/**
 * The deepest subcommand `rawArgs` names. Positional tokens are walked
 * in order; flags are skipped (no aact parent command takes a valued
 * flag before its subcommand).
 */
export const resolveCommandPath = async (
  root: AnyCommand,
  rawArgs: readonly string[],
): Promise<ResolvedCommand> => {
  let cmd = root;
  let parent: AnyCommand | undefined;
  const path: string[] = [];
  for (const arg of rawArgs) {
    if (arg.startsWith("-")) continue;
    const subCommands = await resolveValue(cmd.subCommands);
    if (!subCommands || !(arg in subCommands)) break;
    const next = await resolveValue(subCommands[arg]);
    if (!next) break;
    parent = cmd;
    cmd = next as AnyCommand;
    path.push(arg);
  }
  return {
    cmd,
    ...(parent === undefined ? {} : { parent }),
    name: path.length > 0 ? path.join(" ") : "aact",
  };
};

const outputModeOf = (
  rawArgs: readonly string[],
): "json" | "sarif" | "text" => {
  if (rawArgs.includes("--sarif")) return "sarif";
  if (rawArgs.includes("--json")) return "json";
  return "text";
};

const plain = (text: string, stream: NodeJS.WriteStream): string =>
  stream.isTTY ? text : stripVTControlCharacters(text);

let pipeClosed = false;

/**
 * Swallow `EPIPE` on stdout: the reader went away (`| head -1`), which
 * is the reader's choice, not a tool failure. Everything after that
 * point has nowhere to go, so further write errors on the destroyed
 * stream are dropped too. Any other stream error still surfaces.
 */
export const handleStdoutError = (error: NodeJS.ErrnoException): void => {
  if (error.code === "EPIPE") {
    pipeClosed = true;
    return;
  }
  if (pipeClosed && error.code === "ERR_STREAM_DESTROYED") return;
  throw error;
};

const exit = async (code: number): Promise<void> => {
  await flushOutput();
  // eslint-disable-next-line n/no-process-exit
  process.exit(code);
};

const reportUsageError = async (
  root: AnyCommand,
  rawArgs: readonly string[],
  error: Error,
  code: string,
  startedAt: number,
): Promise<void> => {
  const resolved = await resolveCommandPath(root, rawArgs);
  const message = stripVTControlCharacters(error.message);
  const mode = outputModeOf(rawArgs);

  if (mode === "text") {
    // Usage goes to stderr: it is the error report, not the command's
    // output, so `aact bogus > out.txt` leaves out.txt empty.
    const usage = await renderUsage(resolved.cmd, resolved.parent);
    process.stderr.write(plain(`${usage}\n\n${message}\n`, process.stderr));
    return;
  }

  const envelope = buildErrorEnvelope({
    command: resolved.name,
    error: new ToolError("cli.usage", message, { code }),
    startedAt,
    configPath: null,
    source: null,
  });
  const reporter: Reporter<null> =
    mode === "sarif" ? new SarifReporter<null>() : new JsonReporter<null>();
  await reporter.emit({ envelope });
};

const kebab = (name: string): string =>
  name.replaceAll(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** citty's error shape, so `reportUsageError` treats it like its own. */
const usageError = (code: string, message: string): Error =>
  Object.assign(new Error(message), { name: "CLIError", code });

/**
 * citty ignores flags a command does not declare, so a typo passes
 * silently — and `check --fix --dryrun` writes to disk what the user
 * meant only to preview. Reject any flag the resolved command does not
 * declare (by name, kebab or camel form, alias, or `--no-` negation).
 */
export const assertKnownFlags = async (
  root: AnyCommand,
  rawArgs: readonly string[],
): Promise<void> => {
  const { cmd } = await resolveCommandPath(root, rawArgs);
  // A command with subcommands did not resolve to a leaf (`aact bogus`):
  // citty reports that as an unknown command, which is the better error.
  if (await resolveValue(cmd.subCommands)) return;
  interface FlagDef {
    readonly type?: string;
    readonly alias?: string | readonly string[];
  }
  const defs: Readonly<Record<string, FlagDef>> =
    ((await resolveValue(cmd.args)) as
      | Readonly<Record<string, FlagDef>>
      | undefined) ?? {};
  // Accepted by every command whether or not it declares them: the output
  // mode flags are part of the CLI contract (`run.ts` reads them from the
  // parsed args), and `--no-color` is read process-wide (output/colors.ts).
  const known = new Set<string>(["json", "sarif", "no-color"]);
  for (const [name, def] of Object.entries(defs)) {
    if (def.type === "positional") continue;
    for (const n of [name, ...[def.alias ?? []].flat()]) {
      known.add(n);
      known.add(kebab(n));
      if (def.type === "boolean") {
        known.add(`no-${n}`);
        known.add(`no-${kebab(n)}`);
      }
    }
  }
  for (const arg of rawArgs) {
    if (arg === "--") break;
    // A lone "-" is stdin; "-1" is a value, not a flag.
    if (!arg.startsWith("-") || arg === "-" || /^-\d/.test(arg)) continue;
    const name = arg.replace(/^--?/, "").split("=", 1)[0];
    if (known.has(name)) continue;
    throw usageError(
      "EARG_UNKNOWN",
      `Unknown option \`${arg.split("=", 1)[0]}\``,
    );
  }
};

/**
 * Run the aact CLI. Mirrors citty's `runMain` (help, version, dispatch)
 * with aact's exit-code and stream contract applied to the failures.
 */
export const runCli = async (
  root: AnyCommand,
  rawArgs: readonly string[] = process.argv.slice(2),
): Promise<void> => {
  const startedAt = Date.now();
  process.stdout.on("error", handleStdoutError);
  try {
    if (rawArgs.some((arg) => HELP_FLAGS.has(arg))) {
      const resolved = await resolveCommandPath(root, rawArgs);
      process.stdout.write(
        plain(
          `${await renderUsage(resolved.cmd, resolved.parent)}\n\n`,
          process.stdout,
        ),
      );
      await exit(0);
      return;
    }
    if (rawArgs.length === 1 && VERSION_FLAGS.has(rawArgs[0])) {
      const meta = await resolveValue(root.meta);
      process.stdout.write(`${meta?.version ?? "unknown"}\n`);
      await exit(0);
      return;
    }
    await assertKnownFlags(root, rawArgs);
    await runCommand(root, { rawArgs: [...rawArgs] });
  } catch (error) {
    const code = usageErrorCode(error);
    if (code !== undefined) {
      await reportUsageError(root, rawArgs, error as Error, code, startedAt);
      await exit(2);
      return;
    }
    // Commands catch their own failures into an envelope; reaching this
    // point is an aact bug. Still a tool error, so exit 2.
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    await exit(2);
  }
};
