import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";

import { load } from "../../../src/formats/structurizr/load";

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-extends-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const write = async (files: Record<string, string>): Promise<void> => {
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  }
};

const loadChild = () => load(path.join(dir, "child.dsl"));

const PARENT = `workspace "Base" "Shared" {
  !identifiers hierarchical
  !const "TEAM" "Checkout"
  model {
    archetypes {
      service = container { tag "Service" }
    }
    shop = softwareSystem "Shop" {
      web = container "Web"
    }
  }
}`;

describe("Structurizr workspace extends", () => {
  it("carries over the model, identifiers, constants and archetypes", async () => {
    await write({
      "shared/base.dsl": PARENT,
      "child.dsl": `workspace extends shared/base.dsl {
  name "Child"
  model {
    !element shop {
      api = service "API" "\${TEAM}"
    }
    shop.web -> shop.api "Calls"
  }
}`,
    });
    const { model, issues } = await loadChild();
    expect(issues).toEqual([]);
    expect(model.workspace).toEqual({ name: "Child", description: "Shared" });
    expect(model.boundaries.shop?.elementNames).toEqual([
      "shop.web",
      "shop.api",
    ]);
    expect(model.elements["shop.api"]).toMatchObject({
      description: "Checkout",
      tags: ["Service"],
    });
    expect(model.elements["shop.web"]?.relations[0]?.to).toBe("shop.api");
  });

  it("points locations at the file each element came from", async () => {
    await write({
      "base.dsl": PARENT,
      "child.dsl": `workspace extends "base.dsl" {
  model {
    user = person "User"
  }
}`,
    });
    const { model } = await loadChild();
    const user = model.elements.user.sourceLocation!;
    const text = await fs.readFile(user.file, "utf8");
    expect(path.basename(user.file)).toBe("child.dsl");
    expect(text.slice(user.start.offset, user.end.offset)).toBe(
      'user = person "User"',
    );
    const web = model.elements["shop.web"].sourceLocation!;
    expect(path.basename(web.file)).toBe("base.dsl");
    expect(web.start).toMatchObject({ line: 9, col: 7 });
  });

  it("follows a chain and a parent directory path", async () => {
    await write({
      "a.dsl": `workspace { model { a = person "A" } }`,
      "nested/b.dsl": `workspace extends ../a.dsl { model { b = person "B" } }`,
      "child.dsl": `// workspace extends missing.dsl
workspace extends nested/b.dsl {
  model { c = person "C" }
}`,
    });
    const { model } = await loadChild();
    expect(Object.keys(model.elements)).toEqual(["a", "b", "c"]);
  });

  it("extends a JSON workspace", async () => {
    await write({
      "base.json": JSON.stringify({
        name: "Base",
        model: {
          people: [
            {
              id: "1",
              name: "User",
              properties: { "structurizr.dsl.identifier": "user" },
            },
          ],
          softwareSystems: [
            {
              id: "2",
              name: "Shop",
              properties: { "structurizr.dsl.identifier": "shop" },
            },
          ],
        },
      }),
      "child.dsl": `workspace extends base.json {
  model {
    !element "SoftwareSystem://Shop" {
      api = container "API"
    }
    user -> api "Calls"
  }
}`,
    });
    const { model, issues } = await loadChild();
    expect(issues).toEqual([]);
    expect(model.workspace?.name).toBe("Base");
    expect(model.boundaries.shop?.elementNames).toEqual(["api"]);
    expect(model.elements.user?.relations[0]?.to).toBe("api");
  });

  it("does not download a parent, and says so", async () => {
    await write({
      "child.dsl": `workspace extends https://example.com/base.dsl {
  model { user = person "User" }
}`,
    });
    const { model, issues } = await loadChild();
    expect(Object.keys(model.elements)).toEqual(["user"]);
    expect(issues).toEqual([
      expect.objectContaining({ code: "extends-not-expanded" }),
    ]);
  });

  it("names a missing parent and where it is referenced", async () => {
    await write({ "child.dsl": `workspace extends base.dsl { model { } }` });
    await expect(loadChild()).rejects.toThrow(
      /workspace extends target not found: .*base\.dsl .*child\.dsl:1:11/u,
    );
  });

  it("rejects a directory and a cycle", async () => {
    await write({
      "base/x.dsl": "workspace { }",
      "child.dsl": `workspace extends base { model { } }`,
    });
    await expect(loadChild()).rejects.toThrow(/is a directory/u);
    await write({ "child.dsl": `workspace extends child.dsl { model { } }` });
    await expect(loadChild()).rejects.toThrow(/cycle/u);
  });

  it("still rejects two unrelated workspaces in one file", async () => {
    await write({ "child.dsl": `workspace { }\nworkspace { }` });
    await expect(loadChild()).rejects.toThrow(/Failed to parse/u);
  });
});
