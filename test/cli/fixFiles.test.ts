import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  assertUnchanged,
  readSourceText,
  withInterruptRestore,
  writeFileAtomic,
} from "../../src/cli/fixFiles";
import { canSymlink } from "../helpers/canSymlink";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aact-fixfiles-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readSourceText", () => {
  it("decodes UTF-8 and refuses anything else", async () => {
    const good = path.join(dir, "good.puml");
    await writeFile(good, "café");
    expect(await readSourceText(good)).toBe("café");
    const bad = path.join(dir, "bad.puml");
    await writeFile(bad, Buffer.from([0x63, 0x61, 0x66, 233]));
    await expect(readSourceText(bad)).rejects.toMatchObject({
      kind: "fix.sourceNotUtf8",
    });
  });
});

describe("assertUnchanged", () => {
  it("passes on the same text, throws on changed or missing files", async () => {
    const file = path.join(dir, "a.puml");
    await writeFile(file, "one");
    await expect(assertUnchanged(file, "one")).resolves.toBeUndefined();
    await expect(assertUnchanged(file, "two")).rejects.toMatchObject({
      kind: "fix.sourceChanged",
    });
    await expect(
      assertUnchanged(path.join(dir, "gone.puml"), "one"),
    ).rejects.toMatchObject({ kind: "fix.sourceChanged" });
  });
});

describe("writeFileAtomic", () => {
  // Windows has no POSIX mode bits to keep.
  it.skipIf(process.platform === "win32")(
    "keeps the file mode and leaves no temporary file",
    async () => {
      const file = path.join(dir, "a.puml");
      await writeFile(file, "old");
      await chmod(file, 0o640);
      await writeFileAtomic(file, "new");
      expect(await readFile(file, "utf8")).toBe("new");
      expect((await stat(file)).mode & 0o777).toBe(0o640);
      expect(await readdir(dir)).toEqual(["a.puml"]);
    },
  );

  it.skipIf(!canSymlink)(
    "writes through a symlink, keeping the link",
    async () => {
      const target = path.join(dir, "real.puml");
      const link = path.join(dir, "link.puml");
      await writeFile(target, "old");
      await symlink(target, link);
      await writeFileAtomic(link, "new");
      expect((await lstat(link)).isSymbolicLink()).toBe(true);
      expect(await readFile(target, "utf8")).toBe("new");
    },
  );

  it("creates a file that doesn't exist yet", async () => {
    const file = path.join(dir, "new.puml");
    await writeFileAtomic(file, "x");
    expect(await readFile(file, "utf8")).toBe("x");
  });

  it("refuses a read-only file", async () => {
    const file = path.join(dir, "ro.puml");
    await writeFile(file, "old");
    await chmod(file, 0o444);
    await expect(writeFileAtomic(file, "new")).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("old");
  });

  it("removes the temporary file when the rename fails", async () => {
    const target = path.join(dir, "adir");
    await mkdir(target);
    await writeFile(path.join(target, "keep"), "");
    await expect(writeFileAtomic(target, "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["adir"]);
  });
});

describe("withInterruptRestore", () => {
  // The handlers are called directly: emitting a real SIGINT would reach
  // the test runner's own handlers too.
  const trapped = () => {
    const handlers = new Map<string, (signal: NodeJS.Signals) => void>();
    const once = vi.spyOn(process, "once").mockImplementation(((
      event: string,
      handler: never,
    ) => {
      handlers.set(event, handler);
      return process;
    }) as never);
    const off = vi.spyOn(process, "off");
    const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
    return {
      handlers,
      off,
      kill,
      restore: () => {
        once.mockRestore();
        off.mockRestore();
        kill.mockRestore();
      },
    };
  };

  it("puts the originals back and re-raises SIGINT", async () => {
    const file = path.join(dir, "a.puml");
    await writeFile(file, "new");
    const t = trapped();
    try {
      await withInterruptRestore(new Map([[file, "old"]]), [file], () => {
        t.handlers.get("SIGINT")!("SIGINT");
        return Promise.resolve();
      });
      expect(t.kill).toHaveBeenCalledWith(process.pid, "SIGINT");
      expect(await readFile(file, "utf8")).toBe("old");
    } finally {
      t.restore();
    }
  });

  it("re-raises SIGTERM and removes its handlers afterwards", async () => {
    const t = trapped();
    try {
      await withInterruptRestore(
        new Map(),
        [path.join(dir, "missing", "x")],
        () => {
          t.handlers.get("SIGTERM")!("SIGTERM");
          return Promise.resolve();
        },
      );
      expect(t.kill).toHaveBeenCalledWith(process.pid, "SIGTERM");
      const removed = t.off.mock.calls.map(([event]) => event);
      expect(removed).toEqual(expect.arrayContaining(["SIGINT", "SIGTERM"]));
    } finally {
      t.restore();
    }
  });
});
