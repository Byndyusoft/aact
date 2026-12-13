import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

import type { AactConfig, DiffData, Model } from "aact";
import { analyzeArchitecture, computeDiff, loadBaseline } from "aact";

import { runChecks } from "./check.js";
import { errorLocation } from "./errors.js";
import { loadModelFromConfig } from "./load-model.js";
import type {
  ErrorLocation,
  ModelEnvelope,
  ServerHandle,
  ViewError,
} from "./server.js";
import { startServer } from "./server.js";
import type { WatcherHandle } from "./watcher.js";
import { startWatcher } from "./watcher.js";

/**
 * Inputs the core `aact view` subcommand hands over after loading
 * and validating the user's config. Everything is already resolved
 * — paths are absolute, the customRules array is parsed — so the
 * companion has no business touching the loader pipeline a second
 * time. It just hosts the UI on top of what's already in memory.
 */
export interface RunWorkbenchOptions {
  /** Loaded + validated `aact.config.ts` payload. `null` when there
   *  is none yet: the workbench shows how to create one and calls
   *  `loadConfig` whenever something changes in `cwd`. */
  readonly config: AactConfig | null;
  /** Loads the config once one exists; throws while there is none. */
  readonly loadConfig?: () => Promise<{
    readonly config: AactConfig;
    readonly configPath: string | null;
  }>;
  /** Directory watched for a new config; defaults to `process.cwd()`. */
  readonly cwd?: string;
  /** Absolute path to the resolved config file, or `null` when the
   *  caller (rarely) skipped config discovery. */
  readonly configPath: string | null;
  /** Override port. When omitted, listhen picks the next free
   *  port — the workbench prints the URL it actually bound to. */
  readonly port?: number;
  /** Suppress the automatic browser-open. The URL still prints to
   *  stdout so CI / headless flows can pick it up. */
  readonly noOpen?: boolean;
  /** Baseline input for diff mode (file path, git ref, or `-`).
   *  When set, the workbench loads two models, runs `computeDiff`,
   *  and exposes the result on the envelope so the SPA renders a
   *  diff overlay. Current side stays the configured source. */
  readonly diffBaseline?: string;
  /** Explicit format hint for the diff baseline — required for
   *  stdin input or non-canonical file extensions. */
  readonly diffBaselineFormat?: string;
}

export interface RunWorkbenchResult {
  /** `0` when the user quit cleanly; `2` when the server failed to
   *  boot (port collision the picker couldn't escape, file
   *  watcher errored, etc.). */
  readonly exitCode: 0 | 2;
  /** URL the workbench bound to, or `null` if the boot failed
   *  before binding. Surfaced on the core CLI's `ViewData`
   *  envelope so CI / agents can pick up where the session went. */
  readonly url: string | null;
  /** Why the boot failed, when `exitCode` is `2`. The core CLI turns it
   *  into a `view.bootFailed` diagnostic so `--json` callers see it. */
  readonly error?: string;
}

/** Options once a config is in hand. */
type Loaded = RunWorkbenchOptions & { readonly config: AactConfig };

/** The loader's "no config anywhere" error (a ToolError kind). */
const isMissingConfig = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  (error as { kind?: unknown }).kind === "config.missingSource";

const sourceOf = (config: AactConfig): string =>
  typeof config.source === "string" ? config.source : config.source.path;

const createAuthToken = (): string => randomBytes(24).toString("base64url");

/**
 * Loaded diff baseline kept in closure for the lifetime of the
 * workbench process. Baseline is immutable per session — a git ref
 * never moves, and even a file path is taken at boot time. The
 * watcher only re-reads the current side; we never need to reload
 * the baseline.
 */
interface CachedBaseline {
  readonly model: Model;
  readonly source: string;
  readonly format: string;
}

/**
 * Version of the installed `aact`, for the envelope `meta`. aact does
 * not export it, so walk up from the resolved entry point to its
 * package.json. Informational only: "unknown" on any failure.
 */
const readAactVersion = async (): Promise<string> => {
  try {
    const require = createRequire(import.meta.url);
    let dir = path.dirname(require.resolve("aact"));
    for (;;) {
      const manifest = path.join(dir, "package.json");
      try {
        const pkg = JSON.parse(await readFile(manifest, "utf8")) as {
          name?: unknown;
          version?: unknown;
        };
        if (pkg.name === "aact" && typeof pkg.version === "string") {
          return pkg.version;
        }
      } catch {
        // no manifest at this level — keep walking up
      }
      const parent = path.dirname(dir);
      if (parent === dir) return "unknown";
      dir = parent;
    }
  } catch {
    return "unknown";
  }
};

const loadDiffBaseline = async (
  options: Loaded,
): Promise<CachedBaseline | undefined> => {
  if (!options.diffBaseline) return undefined;
  // Same as `aact diff`: a baseline in the configured format is read
  // with the configured source options (e.g. compose `naming`), so an
  // unchanged file does not diff against itself.
  const source = options.config.source;
  const configured =
    typeof source === "string" || source.type === undefined
      ? {}
      : {
          fallbackFormat: source.type,
          ...(source.options === undefined
            ? {}
            : { optionsByFormat: { [source.type]: source.options } }),
        };
  const result = await loadBaseline({
    arg: options.diffBaseline,
    sideLabel: "baseline",
    ...configured,
    ...(options.diffBaselineFormat
      ? { formatOverride: options.diffBaselineFormat }
      : {}),
  });
  return {
    model: result.model,
    source: result.side.source,
    format: result.side.format,
  };
};

/** Build a `ModelEnvelope` from a single in-process loadModel call.
 *  Mirrors the wider `aact model --json` envelope so the SPA can
 *  reuse aact's contract — schemaVersion stays at `1`. */
const buildEnvelope = async (
  options: Loaded,
  aactVersion: string,
  baseline: CachedBaseline | undefined,
): Promise<ModelEnvelope> => {
  const startedAt = performance.now();
  const { model, issues } = await loadModelFromConfig(options.config);
  // Architecture metrics for the optional UI overlay. Same options
  // path as the CLI (`src/cli/commands/analyze.ts`), so the user's
  // `config.analyze.{syncTechnologies, asyncTechnologies, exclude,
  // topN}` flows uniformly between `aact analyze` and the workbench.
  const { report: analysis } = analyzeArchitecture(
    model,
    options.config.analyze,
  );
  // Rule violations for the Issues layer — same rules and options as
  // `aact check`.
  const check = runChecks(model, options.config);
  // Compute diff against the cached baseline when diff mode is on.
  // Reuses the same `computeDiff` the CLI runs — no second pipeline.
  let diff: { baselineModel: Model; data: DiffData } | undefined;
  if (baseline) {
    const data = computeDiff(
      baseline.model,
      model,
      { source: baseline.source, format: baseline.format },
      { source: sourceOf(options.config), format: options.config.source.type },
      // Diff options come at defaults for the workbench — the user
      // can tune via `aact diff` for CLI workflows; the workbench is
      // optimised for "show me what changed" rather than threshold
      // tuning.
    );
    diff = { baselineModel: baseline.model, data };
  }
  return {
    schemaVersion: 1,
    command: "view",
    ok: true,
    exitCode: 0,
    data: {
      model,
      issues: [...issues],
      analysis,
      check,
      ...(diff ? { diff } : {}),
    },
    diagnostics: [],
    meta: {
      aactVersion,
      durationMs: Math.round(performance.now() - startedAt),
      configPath: options.configPath,
      source: sourceOf(options.config),
    },
  };
};

const buildReloadError = (
  options: RunWorkbenchOptions,
  error: unknown,
  startedAt: number,
): ViewError => {
  const source = options.config ? sourceOf(options.config) : "";
  return {
    message: error instanceof Error ? error.message : String(error),
    source,
    configPath: options.configPath,
    durationMs: Math.round(performance.now() - startedAt),
    at: new Date().toISOString(),
    ...withLocation(errorLocation(error, source)),
  };
};

const withLocation = (
  location: ErrorLocation | undefined,
): { location?: ErrorLocation } => (location ? { location } : {});

/**
 * Lifecycle entry point invoked by the core `aact view` subcommand
 * via dynamic import.
 *
 * Boots the local HTTP server (listhen-picked port, browser opens
 * unless `--no-open`), serves the inline workbench page, exposes
 * `GET /api/model` + the `/api/ws` push channel, and wires a
 * chokidar watcher on `config.source.path` so every save triggers
 * a re-load + broadcast.
 *
 * Resolves only when the user terminates the session (Ctrl-C /
 * SIGTERM); the core CLI then propagates the exit code into the
 * envelope. Defensive cleanup: signal handlers tear the watcher
 * + listener down so a hard-killed Node process doesn't leak the
 * port or a stuck file watcher into the editor's `.fseventsd`.
 */
export const runWorkbench = async (
  options: RunWorkbenchOptions,
): Promise<RunWorkbenchResult> => {
  // Resolve aact version lazily — it's only surfaced on the
  // envelope `meta`, no need to crash the boot if the workspace
  // is mid-rebuild. Falls back to "unknown".
  const aactVersion = await readAactVersion();

  let server: ServerHandle | undefined;

  try {
    const authToken = createAuthToken();
    const dir = options.cwd ?? process.cwd();
    let loaded: Loaded | null = options.config ? (options as Loaded) : null;
    if (!loaded && !options.loadConfig) {
      throw new Error("No aact config to show, and no way to load one.");
    }
    // Load the diff baseline once at boot — git refs are immutable
    // and file paths are taken at session start. The watcher only
    // tracks the current side; baseline never reloads.
    let baseline = loaded ? await loadDiffBaseline(loaded) : undefined;
    server = await startServer({
      ...(options.port === undefined ? {} : { port: options.port }),
      ...(options.noOpen === undefined ? {} : { noOpen: options.noOpen }),
      initialEnvelope: loaded
        ? await buildEnvelope(loaded, aactVersion, baseline)
        : { waiting: { dir } },
      authToken,
    });

    // eslint-disable-next-line no-console -- intentional user-facing banner
    console.log(`▸ aact view ready at ${server.url}`);
    if (options.noOpen) {
      // eslint-disable-next-line no-console
      console.log(`  open it manually — --no-open suppressed auto-launch`);
    }
    if (baseline) {
      // eslint-disable-next-line no-console
      console.log(`  diff baseline: ${baseline.source} (${baseline.format})`);
    }

    const reload = async (current: Loaded): Promise<void> => {
      const startedAt = performance.now();
      try {
        const next = await buildEnvelope(current, aactVersion, baseline);
        server?.broadcast(next);
        // eslint-disable-next-line no-console
        console.log(
          `  ↻ reloaded (${Object.keys(next.data.model.elements).length} elements, ${next.data.issues.length} issues)`,
        );
      } catch (error) {
        const viewError = buildReloadError(current, error, startedAt);
        server?.broadcastError(viewError);
        // eslint-disable-next-line no-console
        console.error(`  ✗ reload failed: ${viewError.message}`);
      }
    };
    const onWatchError = (error: unknown): void => {
      const viewError = buildReloadError(
        loaded ?? options,
        error,
        performance.now(),
      );
      server?.broadcastError(viewError);
      // eslint-disable-next-line no-console
      console.error(`  ✗ watcher failed: ${viewError.message}`);
    };
    const watchSource = (current: Loaded): WatcherHandle => {
      // eslint-disable-next-line no-console
      console.log(
        `  watching ${sourceOf(current.config)} for changes (Ctrl-C to stop)`,
      );
      return startWatcher({
        paths: [sourceOf(current.config)],
        onChange: () => reload(current),
        onError: onWatchError,
      });
    };

    let watcher: WatcherHandle;
    if (loaded) {
      watcher = watchSource(loaded);
    } else {
      // eslint-disable-next-line no-console
      console.log(
        `  no aact config in ${dir} — run \`npx aact init\`; waiting for one (Ctrl-C to stop)`,
      );
      // Wait for a config to appear next to us, then switch to
      // watching the source it names.
      const { loadConfig } = options;
      if (!loadConfig) throw new Error("unreachable: checked above");
      const waitWatcher: WatcherHandle = startWatcher({
        paths: [dir],
        depth: 0,
        onChange: async () => {
          if (loaded) return;
          try {
            const found = await loadConfig();
            loaded = { ...options, ...found };
          } catch (error) {
            if (!isMissingConfig(error)) onWatchError(error);
            return;
          }
          baseline = await loadDiffBaseline(loaded).catch(() => undefined);
          await reload(loaded);
          watcher = watchSource(loaded);
          await waitWatcher.close();
        },
        onError: onWatchError,
      });
      watcher = waitWatcher;
    }

    await new Promise<void>((resolve) => {
      const cleanup = (signal: NodeJS.Signals): void => {
        // eslint-disable-next-line no-console
        console.log(`\n• stopping (${signal})…`);
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        void Promise.allSettled([watcher.close(), server?.close()]).then(() =>
          resolve(),
        );
      };
      const onSigint = (): void => cleanup("SIGINT");
      const onSigterm = (): void => cleanup("SIGTERM");
      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigterm);
    });

    return { exitCode: 0, url: server.url };
  } catch (error) {
    if (server) await server.close().catch(() => {});
    const message = error instanceof Error ? error.message : String(error);
    return { exitCode: 2, url: server?.url ?? null, error: message };
  }
};
