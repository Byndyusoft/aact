import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { AactConfig } from "../../config";
import { loadAndValidateConfig } from "../loadConfig";
import type { Diagnostic, Renderer } from "../output";
import { ToolError } from "../output";
import { findFreePort } from "../portProbe";
import type { ExecuteResult } from "../run";
import { cliCommandWithConfig } from "../run";
import { configArg } from "../sharedArgs";
import { sourceArg } from "../sourceArg";

/**
 * Public `data` envelope for `aact view`. Stays minimal — the
 * subcommand's job is to delegate to the companion package; what
 * lands in the envelope is the bookkeeping a CI or agent might
 * still want (which URL did the workbench bind to, did the user
 * quit clean) once the long-running session ends.
 */
export interface ViewData {
  /** Always "@aact/view". Single value today; a future build that
   *  detects an alternative compatible companion can broaden the
   *  field without rewriting the contract. */
  readonly companion: "@aact/view";
  /** URL the workbench bound to, when the server actually came
   *  up. `null` when the companion exited before binding (e.g.
   *  port collision the picker couldn't escape). */
  readonly url: string | null;
}

/**
 * Shape we expect on the companion's default export. Deliberately
 * narrow — the core CLI never reaches into anything else. The
 * actual signatures live in `packages/view/src/index.ts` and stay
 * the single source of truth; this is the compile-time shape we
 * `import()` against.
 */
interface ViewCompanionModule {
  readonly runWorkbench: (options: {
    /** `null`: no config yet — the workbench shows how to create one
     *  and calls `loadConfig` when a config file appears in `cwd`.
     *  Older companions reject it and exit 2 (view.bootFailed). */
    readonly config: AactConfig | null;
    readonly configPath: string | null;
    readonly loadConfig?: () => Promise<{
      readonly config: AactConfig;
      readonly configPath: string | null;
    }>;
    readonly cwd?: string;
    readonly port?: number;
    readonly noOpen?: boolean;
    /** Baseline input for diff mode: file path, git ref
     *  (`main:arch.dsl`), or `-` for stdin. When provided, the
     *  workbench loads two models, computes the diff, and exposes
     *  it on the envelope so the SPA can render a diff overlay. */
    readonly diffBaseline?: string;
    /** Optional explicit format hint for the baseline — useful for
     *  stdin input or non-canonical extensions. */
    readonly diffBaselineFormat?: string;
  }) => Promise<{
    readonly exitCode: 0 | 2;
    readonly url?: string | null;
    readonly error?: string;
  }>;
}

const isModuleNotFound = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === "MODULE_NOT_FOUND" || code === "ERR_MODULE_NOT_FOUND") {
    return true;
  }
  return /Cannot find (?:module|package) ['"]@aact\/view['"]/.test(
    error.message,
  );
};

/**
 * The dist-tag the install hint and prompt target. Tied to the
 * core's release channel — `latest` since v3.0.0 GA. Keep the core and
 * the companion on the same tag: a hint that mixes channels installs
 * two halves that were never released together.
 */
const COMPANION_DIST_TAG = "latest";
const CORE_INSTALL_SPEC = `aact@${COMPANION_DIST_TAG}`;
const COMPANION_INSTALL_SPEC = `@aact/view@${COMPANION_DIST_TAG}`;

const fullCompanionInstallHint = [
  `aact view needs the @aact/view companion package. Three ways to get it:`,
  ``,
  `1) Project-local (recommended):`,
  `     pnpm add -D aact@${COMPANION_DIST_TAG} ${COMPANION_INSTALL_SPEC}`,
  `     (or: npm i -D … / yarn add -D … )`,
  `     then re-run \`npx aact view\` from the project root.`,
  ``,
  `2) One-off run (no install lingers):`,
  `     npx -p aact@${COMPANION_DIST_TAG} -p ${COMPANION_INSTALL_SPEC} aact view`,
  ``,
  `3) Global (architect using aact across many repos):`,
  `     npm i -g aact@${COMPANION_DIST_TAG} ${COMPANION_INSTALL_SPEC}`,
  `     then \`aact view\` from any project with aact.config.ts.`,
].join("\n");

/**
 * `aact` was invoked from an npm/pnpm temp cache (`npx aact view`,
 * `pnpm dlx aact view`). In that mode there is no project node
 * tree we can install the companion into so it resolves on retry —
 * a `pnpm add` in cwd writes to a different tree than the one the
 * core CLI is being resolved from. Tell the user to use the
 * multi-package one-off form instead.
 */
const isRunningFromTempCache = (): boolean => {
  const here = fileURLToPath(import.meta.url);
  // Match temp-cache markers that appear as path segments. Confirmed
  // layouts as of 2026-05:
  //   npm npx (any version): `~/.npm/_npx/<hash>/` or
  //     `%LocalAppData%/npm-cache/_npx/` on Windows.
  //   pnpm 10+: `~/Library/Caches/pnpm/dlx/<hash>/` (mac),
  //     `~/.cache/pnpm/dlx/<hash>/` (Linux), `%LocalAppData%/pnpm/
  //     Cache/dlx/<hash>/` (Windows).
  //   pnpm ≤9: `~/.pnpm/.dlx/<hash>/`.
  //   yarn berry: `$TMPDIR/xfs-XXX/dlx-XXX-RAND/` — `dlx` is a prefix
  //     of the deepest segment, not its full value. The `\b` word
  //     boundary lets us match `dlx`, `dlx-`, and `.dlx` while still
  //     refusing accidental hits like `apt-build-dlxide`.
  return /[/\\](?:_npx|\.?dlx)\b/.test(here);
};

const importCompanion = async (
  resolutionRoot?: string,
): Promise<ViewCompanionModule> => {
  // Dynamic import via a string variable keeps the core build from
  // trying to resolve @aact/view at bundle time — unbuild would
  // otherwise either externalise it (fine) or warn. The companion
  // is genuinely optional; the import happens only when the user
  // invokes `aact view`.
  const specifier = resolutionRoot
    ? pathToFileURL(
        createRequire(path.join(resolutionRoot, "package.json")).resolve(
          "@aact/view",
        ),
      ).href
    : "@aact/view";
  const mod = (await import(specifier)) as ViewCompanionModule;
  if (typeof mod.runWorkbench !== "function") {
    throw new ToolError(
      "view.bootFailed",
      "@aact/view is installed but does not export runWorkbench — version mismatch?",
    );
  }
  return mod;
};

type PackageManager = "pnpm" | "yarn" | "bun" | "npm";

/** Detect the package manager the user's project already commits
 *  to. Lockfile-first so a repo that ships pnpm-lock.yaml doesn't
 *  accidentally splice an `npm install` against it. Falls back to
 *  npm — universally available. */
export const detectPackageManager = (cwd: string): PackageManager => {
  if (existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  // `bun.lock` since Bun 1.2, the binary `bun.lockb` before.
  if (["bun.lock", "bun.lockb"].some((f) => existsSync(path.join(cwd, f))))
    return "bun";
  return "npm";
};

const installArgs = (pm: PackageManager): readonly string[] => {
  if (pm === "pnpm") {
    return ["add", "-D", CORE_INSTALL_SPEC, COMPANION_INSTALL_SPEC];
  }
  if (pm === "yarn") {
    return ["add", "-D", CORE_INSTALL_SPEC, COMPANION_INSTALL_SPEC];
  }
  if (pm === "bun") {
    return ["add", "-d", CORE_INSTALL_SPEC, COMPANION_INSTALL_SPEC];
  }
  return ["install", "--save-dev", CORE_INSTALL_SPEC, COMPANION_INSTALL_SPEC];
};

/** Ask the user before installing. Non-TTY environments (CI,
 *  piped output) skip the prompt and fall through to the install
 *  hint — surprising a script with an interactive package install
 *  would be worse than a clear error. */
const promptInstall = async (pm: PackageManager): Promise<boolean> => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  const { default: consola } = await import("consola");
  const answer = await consola.prompt(
    `aact view needs @aact/view to render the workbench.\nInstall it now via \`${pm} ${installArgs(pm).join(" ")}\`?`,
    { type: "confirm", initial: true, cancel: "reject" },
  );
  return answer === true;
};

const runInstall = (pm: PackageManager, cwd: string): Promise<void> =>
  new Promise((resolve, reject) => {
    const child = spawn(pm, [...installArgs(pm)], {
      stdio: "inherit",
      cwd,
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new ToolError(
            "view.bootFailed",
            `${pm} install exited with code ${code ?? "?"}; install @aact/view manually and retry.`,
          ),
        );
    });
  });

const loadProjectCompanion = async (
  cwd: string,
): Promise<ViewCompanionModule | undefined> => {
  if (!existsSync(path.join(cwd, "package.json"))) return undefined;
  try {
    return await importCompanion(cwd);
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (isModuleNotFound(error)) return undefined;
    throw new ToolError(
      "view.bootFailed",
      `Failed to load @aact/view from the current project: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
};

const loadCompanion = async (): Promise<ViewCompanionModule> => {
  try {
    return await importCompanion();
  } catch (error) {
    if (error instanceof ToolError) throw error;
    if (!isModuleNotFound(error)) {
      throw new ToolError(
        "view.bootFailed",
        `Failed to load @aact/view: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    // Module missing. Auto-install never runs silently — we always
    // require an explicit yes; and there are contexts where even
    // an approved install doesn't help, so we skip prompting and
    // give targeted instructions instead:
    //   • npx / pnpm dlx temp cache — cwd's node tree is unrelated
    //     to the one resolving our binary, so adding the companion
    //     in cwd doesn't show up on retry import.
    //   • cwd without package.json — no tree to install into.
    const cwd = process.cwd();
    const hasPackageJson = existsSync(path.join(cwd, "package.json"));
    const projectCompanion = await loadProjectCompanion(cwd);
    if (projectCompanion) return projectCompanion;
    if (isRunningFromTempCache()) {
      throw new ToolError(
        "view.companionMissing",
        [
          `aact was launched from an npx / pnpm dlx cache, so installing the`,
          `companion into the current project would not be visible to the`,
          `running CLI. Use one of these instead:`,
          ``,
          `  • One-off (no install lingers):`,
          `      npx -p aact@${COMPANION_DIST_TAG} -p ${COMPANION_INSTALL_SPEC} aact view`,
          `  • Project-local:`,
          `      pnpm add -D aact@${COMPANION_DIST_TAG} ${COMPANION_INSTALL_SPEC}`,
          `      then \`npx aact view\` (no version spec — npx then prefers the`,
          `      locally-installed aact + companion).`,
          `  • Global:`,
          `      npm i -g aact@${COMPANION_DIST_TAG} ${COMPANION_INSTALL_SPEC}`,
        ].join("\n"),
      );
    }

    if (!hasPackageJson) {
      throw new ToolError("view.companionMissing", fullCompanionInstallHint);
    }
    const pm = detectPackageManager(cwd);
    let approved: boolean;
    try {
      approved = await promptInstall(pm);
    } catch {
      // Prompt cancelled (Ctrl-C / Esc) — treat as decline.
      approved = false;
    }
    if (!approved) {
      throw new ToolError("view.companionMissing", fullCompanionInstallHint);
    }
    await runInstall(pm, cwd);
    return await importCompanion(cwd);
  }
};

interface ViewArgs {
  readonly config?: string;
  readonly port?: string;
  /** citty folds `--no-open` into `open: false`; default true. */
  readonly open?: boolean;
  readonly diff?: string;
  readonly "diff-format"?: string;
}

const DEFAULT_PORT = 3000;
const MAX_AUTO_PORT = 3100;

const parsePort = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) {
    throw new ToolError(
      "view.bootFailed",
      `--port must be an integer (got "${raw}")`,
    );
  }
  const port = Number(raw);
  if (port < 0 || port > 65_535) {
    throw new ToolError(
      "view.bootFailed",
      `--port must be in range 0..65535 (got "${raw}")`,
    );
  }
  return port;
};

export const executeView = async (
  config: AactConfig | null,
  args: ViewArgs,
  configPath: string | null,
): Promise<ExecuteResult<ViewData>> => {
  const companion = await loadCompanion();
  // No --port: probe 3000.. ourselves on IPv4 *and* IPv6 (wildcard and
  // loopback). The companion's picker checks fewer addresses and hands
  // out a port another local server already answers `localhost` on.
  const port =
    parsePort(args.port) ?? (await findFreePort(DEFAULT_PORT, MAX_AUTO_PORT));
  const result = await companion.runWorkbench({
    config,
    configPath,
    ...(config === null
      ? {
          cwd: process.cwd(),
          loadConfig: async () => {
            const loaded = await loadAndValidateConfig();
            return { config: loaded.config, configPath: loaded.configPath };
          },
        }
      : {}),
    ...(port === undefined ? {} : { port }),
    noOpen: args.open === false,
    ...(args.diff ? { diffBaseline: args.diff } : {}),
    ...(args["diff-format"] ? { diffBaselineFormat: args["diff-format"] } : {}),
  });
  // A companion that failed to boot says why (newer @aact/view); an
  // older one only printed it to stderr, so fall back to a generic note.
  const diagnostics: Diagnostic[] =
    result.exitCode === 2
      ? [
          {
            kind: "view.bootFailed",
            message: result.error ?? "aact view failed to start",
            severity: "error",
          },
        ]
      : [];
  return {
    data: {
      companion: "@aact/view",
      url: result.url ?? null,
    },
    exitCode: result.exitCode,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
};

const renderViewText: Renderer<ViewData> = (envelope, sink) => {
  if (envelope.data.url) {
    sink.write(`✔ aact view session ended (${envelope.data.url})\n`);
  } else {
    sink.write(`✔ aact view session ended\n`);
  }
};

export const view = cliCommandWithConfig({
  name: "view",
  meta: {
    name: "view",
    description:
      "Open the local architecture workbench in a browser (requires @aact/view)",
  },
  args: {
    ...sourceArg,
    ...configArg,
    port: {
      type: "string",
      description: "Port to bind the workbench server (default: auto-pick)",
    },
    // Declared positively: citty parses `--no-open` as `open: false`, so
    // a `"no-open"` key would never be set.
    open: {
      type: "boolean",
      default: true,
      description: "Auto-open the workbench in a browser (default)",
      negativeDescription:
        "Print the URL instead of auto-opening a browser (CI / headless)",
    },
    diff: {
      type: "string",
      description:
        "Baseline for diff mode (file path, git ref `main:arch.dsl`, or `-` for stdin). Workbench shows the architectural diff on top of the current model.",
    },
    "diff-format": {
      type: "string",
      description:
        "Format hint for the diff baseline (required for stdin or non-canonical extensions)",
    },
  },
  renderText: renderViewText,
  execute: async (ctx, config, execContext) => {
    const args = ctx.args as ViewArgs;
    return executeView(config, args, execContext.configPath);
  },
  // No config anywhere: open the workbench on its "run aact init"
  // screen rather than failing; it picks the config up once written.
  executeWithoutConfig: async (ctx) => executeView(null, ctx.args, null),
});
