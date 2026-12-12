/**
 * `pnpm pack:smoke` — pack both publishable packages into a scratch
 * directory to prove the tarballs build. Portable replacement for the
 * former `mkdir -p /tmp/aact-packs && …` one-liner, which cmd.exe (the
 * shell pnpm uses for scripts on Windows) cannot run.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const destination = path.join(os.tmpdir(), "aact-packs");
mkdirSync(destination, { recursive: true });

const isWindows = process.platform === "win32";

const pnpm = (args: readonly string[]): void => {
  // On Windows `pnpm` is a `.cmd` shim, which only a shell can launch;
  // quote every argument because the temp dir may contain spaces
  // (`C:\Users\First Last\AppData\Local\Temp`).
  const argv = isWindows ? args.map((arg) => `"${arg}"`) : [...args];
  // eslint-disable-next-line sonarjs/no-os-command-from-path -- dev script run by `pnpm pack:smoke`; pnpm is on PATH by construction.
  const result = spawnSync("pnpm", argv, {
    stdio: "inherit",
    shell: isWindows,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `pnpm ${args.join(" ")} exited with ${String(result.status)}`,
    );
  }
};

pnpm(["pack", "--pack-destination", destination]);
pnpm(["--filter", "@aact/view", "pack", "--pack-destination", destination]);

console.log(`Packed into ${destination}`);
