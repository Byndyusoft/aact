import { constants, writeFileSync } from "node:fs";
import {
  access,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";

import path from "pathe";

import { ToolError } from "./output/toolError";

/**
 * File I/O for `check --fix`: strict UTF-8 reads, a guard against the file
 * changing under the fix, and atomic writes that keep the file's mode and
 * write through a symlink to its target.
 */

/** A BOM stays in the text, as in the loaders: fix offsets count it. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * Text of `file`, refusing bytes that aren't UTF-8 — decoding them
 * leniently would turn each into U+FFFD and the fix would write that back.
 */
export const readSourceText = async (file: string): Promise<string> => {
  const raw: unknown = await readFile(file);
  if (typeof raw === "string") return raw;
  try {
    return utf8.decode(raw as Uint8Array);
  } catch {
    throw new ToolError(
      "fix.sourceNotUtf8",
      `Cannot --fix ${file}: it is not valid UTF-8. Convert it to UTF-8 and run again.`,
      { file },
    );
  }
};

/**
 * Throw when `file` no longer holds `expected` — the text the model (and
 * so every fix offset) was built from. Splicing old offsets into new text
 * would rewrite the wrong lines.
 */
export const assertUnchanged = async (
  file: string,
  expected: string,
): Promise<void> => {
  let current: string | undefined;
  try {
    current = await readSourceText(file);
  } catch {
    current = undefined;
  }
  if (current !== expected) {
    throw new ToolError(
      "fix.sourceChanged",
      `--fix stopped, no files changed: ${file} changed while aact was running. Run \`aact check --fix\` again.`,
      { file },
    );
  }
};

let tempCounter = 0;

/**
 * Write `content` to `file` atomically: a temporary file next to the
 * target, then a rename over it. A symlink is followed — its target is
 * replaced, the link stays — the target's permission bits are kept, and
 * a file that isn't writable is refused, as a plain write would.
 */
export const writeFileAtomic = async (
  file: string,
  content: string,
): Promise<void> => {
  let target = file;
  try {
    target = (await realpath(file)) ?? file;
  } catch {
    // A file that doesn't exist yet is written where it was named.
  }
  let mode: number | undefined;
  try {
    const info = await stat(target);
    if (info) mode = info.mode & 0o7777;
  } catch {
    mode = undefined;
  }
  // A rename would replace a read-only file too; refuse like a plain write.
  if (mode !== undefined) await access(target, constants.W_OK);
  tempCounter += 1;
  const temp = path.join(
    path.dirname(target),
    `.${path.basename(target)}.aact-${process.pid}-${tempCounter}.tmp`,
  );
  try {
    await writeFile(temp, content, {
      encoding: "utf8",
      ...(mode === undefined ? {} : { mode }),
    });
    await rename(temp, target);
  } catch (error) {
    await Promise.resolve(unlink(temp)).catch(() => {});
    throw error;
  }
};

/**
 * Run `write` with SIGINT / SIGTERM trapped: an interrupt part-way puts
 * every original back (synchronously — the process is about to exit),
 * then re-raises the signal, instead of leaving a multi-file fix half
 * applied.
 */
export const withInterruptRestore = async <T>(
  originals: ReadonlyMap<string, string>,
  touched: readonly string[],
  write: () => Promise<T>,
): Promise<T> => {
  const onSignal = (signal: NodeJS.Signals): void => {
    for (const file of touched) {
      try {
        writeFileSync(file, originals.get(file) ?? "", "utf8");
      } catch {
        // Best effort: the process is exiting either way.
      }
    }
    // Let the signal do what it would have done without us.
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.kill(process.pid, signal);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    return await write();
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
};
