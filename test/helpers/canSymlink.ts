import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Windows refuses symlinks (EPERM) without admin rights or Developer
 * Mode. Only that case skips a test; any other failure still throws.
 */
const probe = (): boolean => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "aact-symlink-"));
  try {
    symlinkSync(dir, path.join(dir, "link"));
    return true;
  } catch (error) {
    if (
      process.platform === "win32" &&
      (error as NodeJS.ErrnoException).code === "EPERM"
    ) {
      return false;
    }
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

export const canSymlink = probe();
