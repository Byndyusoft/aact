// The UI bundle in dist/ui inlines third-party code (elkjs is EPL-2.0,
// Svelte and Svelte Flow are MIT). Ship their licence texts next to it.
import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);
const out = new URL("../dist/ui/licenses/", import.meta.url);
mkdirSync(out, { recursive: true });

for (const pkg of ["elkjs", "svelte", "@xyflow/svelte"]) {
  const dir = dirname(require.resolve(`${pkg}/package.json`));
  const file = readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  if (!file) throw new Error(`no licence file in ${pkg}`);
  copyFileSync(
    join(dir, file),
    new URL(`${pkg.replace("/", "__")}-${file}`, out),
  );
}
