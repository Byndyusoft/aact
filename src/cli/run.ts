import type { ArgsDef, CommandContext, CommandDef, CommandMeta } from "citty";
import { defineCommand } from "citty";
import path from "pathe";

import type { AactConfig } from "../config";
import { configPathOfFailure, loadAndValidateConfig } from "./loadConfig";
import type {
  CommandResult,
  Diagnostic,
  ExitCode,
  OutputMode,
  Renderer,
  Reporter,
  SarifAdapter,
} from "./output";
import {
  buildEnvelope,
  buildErrorEnvelope,
  flushOutput,
  HumanReporter,
  JsonReporter,
  resolveOutputMode,
  SarifReporter,
  ToolError,
} from "./output";
import { applyPositionalSource } from "./sourceArg";

/**
 * What `execute` returns: domain payload + outcome. The wrapper assembles
 * the envelope (command name, meta.durationMs, configPath, source) so
 * commands don't repeat that bookkeeping.
 */
export interface ExecuteResult<TData> {
  readonly data: TData;
  readonly exitCode: ExitCode;
  readonly diagnostics?: readonly Diagnostic[];
  /** Text-mode hint when the command itself wrote to stdout. */
  readonly stdoutClaimed?: boolean;
}

interface BaseOpts<TArgs extends ArgsDef, TData> {
  /** Command name surfaced in envelope.command (e.g. "analyze", "rule list"). */
  readonly name: string;
  readonly meta: CommandMeta;
  readonly args: TArgs;
  readonly renderText: Renderer<TData>;
  /** Optional — map this command's envelope to a SARIF v2.1.0 log
   *  for `--sarif` output. Commands without an adapter still produce
   *  a valid empty SARIF log (so `aact <whatever> --sarif` doesn't
   *  surprise CI), only `check` ships a meaningful mapping today. */
  readonly sarifAdapter?: SarifAdapter<TData>;
}

export interface PlainCommandOpts<
  TArgs extends ArgsDef,
  TData,
> extends BaseOpts<TArgs, TData> {
  readonly execute: (
    ctx: CommandContext<TArgs>,
  ) => Promise<ExecuteResult<TData>>;
}

export interface ConfigExecutionContext {
  readonly configPath: string | null;
  readonly source: string;
}

export interface ConfigCommandOpts<
  TArgs extends ArgsDef,
  TData,
> extends BaseOpts<TArgs, TData> {
  readonly execute: (
    ctx: CommandContext<TArgs>,
    config: AactConfig,
    execContext: ConfigExecutionContext,
  ) => Promise<ExecuteResult<TData>>;
  /**
   * Runs instead of the missing-config error when no config exists
   * anywhere and no `--config` / positional source was given. Only
   * `aact view` uses it: it opens the workbench and waits for one.
   * A config that exists but fails to load still errors.
   */
  readonly executeWithoutConfig?: (
    ctx: CommandContext<TArgs>,
  ) => Promise<ExecuteResult<TData>>;
}

export const readJsonFlag = (args: unknown): boolean =>
  typeof args === "object" &&
  args !== null &&
  (args as Record<string, unknown>).json === true;

const readSarifFlag = (args: unknown): boolean =>
  typeof args === "object" &&
  args !== null &&
  (args as Record<string, unknown>).sarif === true;

const readConfigArg = (args: unknown): string | undefined => {
  if (typeof args !== "object" || args === null) return undefined;
  const value = (args as Record<string, unknown>).config;
  return typeof value === "string" ? value : undefined;
};

const pickReporter = <TData>(
  mode: OutputMode,
  renderer: Renderer<TData>,
  sarifAdapter?: SarifAdapter<TData>,
): Reporter<TData> => {
  switch (mode) {
    case "json": {
      return new JsonReporter<TData>();
    }
    case "sarif": {
      return new SarifReporter<TData>(sarifAdapter);
    }
    default: {
      return new HumanReporter(renderer);
    }
  }
};

/**
 * Terminates the process with `code` — after the standard streams have
 * drained. `process.exit` is immediate and discards whatever stdout still
 * has buffered, which truncates piped output at the pipe capacity
 * (64 KB); `flushOutput` is the barrier that makes the envelope survive
 * `aact model --json | jq` and subprocess consumers. Await it.
 */
export const exitWith = async (code: ExitCode): Promise<never> => {
  await flushOutput();
  // eslint-disable-next-line n/no-process-exit
  process.exit(code);
};

const assembleResult = <TData>(input: {
  name: string;
  exec: ExecuteResult<TData>;
  startedAt: number;
  configPath: string | null;
  source: string | null;
}): CommandResult<TData> => ({
  envelope: buildEnvelope<TData>({
    command: input.name,
    exitCode: input.exec.exitCode,
    data: input.exec.data,
    diagnostics: input.exec.diagnostics,
    meta: {
      durationMs: Date.now() - input.startedAt,
      configPath: input.configPath,
      source: input.source,
    },
  }),
  ...(input.exec.stdoutClaimed ? { stdoutClaimed: true } : {}),
});

/**
 * Wraps a citty command with the unified output layer. The command's
 * `execute` returns an `ExecuteResult`; the wrapper builds the envelope,
 * picks the reporter from `--json` (CLI flag), and exits with envelope.exitCode.
 *
 * Use this for commands that DON'T load aact.config.ts (init, skill).
 * For config-aware commands use `cliCommandWithConfig`.
 */
export const cliCommand = <TArgs extends ArgsDef, TData>(
  opts: PlainCommandOpts<TArgs, TData>,
): CommandDef<TArgs> =>
  defineCommand({
    meta: opts.meta,
    args: opts.args,
    async run(ctx) {
      const startedAt = Date.now();
      const cliJson = readJsonFlag(ctx.args);
      const cliSarif = readSarifFlag(ctx.args);
      const mode = resolveOutputMode({ cliJson, cliSarif });
      const reporter = pickReporter(mode, opts.renderText, opts.sarifAdapter);

      try {
        const exec = await opts.execute(ctx);
        const result = assembleResult({
          name: opts.name,
          exec,
          startedAt,
          configPath: null,
          source: null,
        });
        await reporter.emit(result);
        await exitWith(result.envelope.exitCode);
      } catch (error) {
        const envelope = buildErrorEnvelope({
          command: opts.name,
          error,
          startedAt,
          configPath: null,
          source: null,
        });
        await reporter.emit({ envelope } as CommandResult<TData>);
        await exitWith(envelope.exitCode);
      }
    },
  });

/**
 * Wrapper variant that loads aact.config.ts via c12 before invoking
 * `execute`. Config-load failures become exit 2 with the appropriate
 * diagnostic kind. `execute` receives the validated config.
 */
export const cliCommandWithConfig = <TArgs extends ArgsDef, TData>(
  opts: ConfigCommandOpts<TArgs, TData>,
): CommandDef<TArgs> =>
  defineCommand({
    meta: opts.meta,
    args: opts.args,
    async run(ctx) {
      const startedAt = Date.now();
      const cliJson = readJsonFlag(ctx.args);
      const cliSarif = readSarifFlag(ctx.args);
      const explicitConfigPath = readConfigArg(ctx.args);

      let config: AactConfig | null = null;
      let resolvedConfigPath: string | null = explicitConfigPath ?? null;
      let loadError: unknown = null;

      try {
        const positional =
          typeof ctx.args.source === "string" && ctx.args.source.length > 0
            ? ctx.args.source
            : undefined;
        const loaded = await loadAndValidateConfig(
          explicitConfigPath,
          positional,
        );
        config = loaded.config;
        // Prefer the path c12 actually resolved (covers both explicit
        // `--config <path>` and default discovery in cwd / parents).
        resolvedConfigPath = loaded.configPath ?? explicitConfigPath ?? null;
      } catch (error) {
        loadError = error;
        resolvedConfigPath =
          configPathOfFailure(error) ?? explicitConfigPath ?? null;
      }

      // Only "no config anywhere" may be papered over by a positional
      // source. A config that exists but is broken, or an explicit
      // `--config` that points nowhere, is the user's real intent failing
      // — dropping it would silently lint with defaults instead.
      const mayFallBack =
        loadError === null ||
        (explicitConfigPath === undefined &&
          loadError instanceof ToolError &&
          loadError.kind === "config.missingSource");

      // A positional `source` arg (model / check / analyze) overrides
      // config.source, or stands in for the config entirely when none was
      // found — so `aact model architecture.dsl` works with no config,
      // matching `aact diff`. `applyPositionalSource` returns the same
      // reference when no positional was given, so the missing-config
      // error below still fires for `aact model` with neither.
      if (mayFallBack) {
        try {
          const withSource = await applyPositionalSource(config, ctx.args);
          if (withSource !== config) {
            if (loadError !== null) resolvedConfigPath = null;
            config = withSource;
            loadError = null;
          }
        } catch (error) {
          config = null;
          loadError = error;
        }
      }

      const mode = resolveOutputMode({ cliJson, cliSarif, config });
      const reporter = pickReporter(mode, opts.renderText, opts.sarifAdapter);

      if (
        opts.executeWithoutConfig &&
        explicitConfigPath === undefined &&
        loadError instanceof ToolError &&
        loadError.kind === "config.missingSource"
      ) {
        try {
          const exec = await opts.executeWithoutConfig(ctx);
          const result = assembleResult({
            name: opts.name,
            exec,
            startedAt,
            configPath: null,
            source: null,
          });
          await reporter.emit(result);
          await exitWith(result.envelope.exitCode);
        } catch (error) {
          const envelope = buildErrorEnvelope({
            command: opts.name,
            error,
            startedAt,
            configPath: null,
            source: null,
          });
          await reporter.emit({ envelope } as CommandResult<TData>);
          await exitWith(envelope.exitCode);
        }
        return;
      }

      if (loadError !== null || config === null) {
        const envelope = buildErrorEnvelope({
          command: opts.name,
          error: loadError ?? new Error("Config did not load"),
          startedAt,
          configPath: resolvedConfigPath,
          source: null,
        });
        await reporter.emit({ envelope } as CommandResult<TData>);
        await exitWith(envelope.exitCode);
        // exitWith is typed `never`, but tests mock process.exit to a no-op
        // — explicit return makes the post-condition (config !== null below)
        // hold in both contexts.
        return;
      }

      const loadedConfig = config;
      // Resolve source to absolute so envelope.meta lines up with
      // configPath (c12 already gives that absolute). Without this
      // the JSON shows `configPath: "/abs/aact.config.ts"` next to
      // `source: "./architecture.puml"` — same envelope, two
      // conventions, downstream tools that join paths break.
      const resolvedSource = path.resolve(loadedConfig.source.path);

      try {
        const exec = await opts.execute(ctx, loadedConfig, {
          configPath: resolvedConfigPath,
          source: resolvedSource,
        });
        const result = assembleResult({
          name: opts.name,
          exec,
          startedAt,
          configPath: resolvedConfigPath,
          source: resolvedSource,
        });
        await reporter.emit(result);
        await exitWith(result.envelope.exitCode);
      } catch (error) {
        const envelope = buildErrorEnvelope({
          command: opts.name,
          error,
          startedAt,
          configPath: resolvedConfigPath,
          source: resolvedSource,
        });
        await reporter.emit({ envelope } as CommandResult<TData>);
        await exitWith(envelope.exitCode);
      }
    },
  });
