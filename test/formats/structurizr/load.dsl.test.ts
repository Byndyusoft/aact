/**
 * `structurizrFormat.load(path/to/workspace.dsl)` reads Structurizr
 * DSL sources directly through the chevrotain parser. This file
 * covers the DSL dispatch path — the JSON path is exercised
 * exhaustively by `load.test.ts`.
 */
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { IncludeNotFoundError } from "../../../src/formats/_shared/includeError";
import { load } from "../../../src/formats/structurizr/load";
import { canSymlink } from "../../helpers/canSymlink";

const ECOMMERCE_DSL = path.resolve(
  __dirname,
  "../../../examples/ecommerce-structurizr/workspace.dsl",
);

describe("structurizrFormat.load — .dsl dispatch", () => {
  it("loads ecommerce workspace.dsl into a populated Model", async () => {
    const result = await load(ECOMMERCE_DSL);

    // Three internal systems (orders/inventory/fulfillment) each
    // gain a Boundary because they contain nested containers;
    // payment and notifications are leaf systems → Containers.
    // Model.elements keyed by DSL identifier (assignedIdentifier).
    expect(Object.keys(result.model.boundaries).sort()).toEqual([
      "fulfillment",
      "inventory",
      "orders",
    ]);
    expect(result.model.elements["payment"]?.kind).toBe("System");
    expect(result.model.elements["notifications"]?.kind).toBe("System");
    expect(result.model.elements["payment"]?.external).toBe(true);
    expect(result.model.elements["notifications"]?.external).toBe(true);

    // Container kinds resolved by name (CRUD → repo tag, DB → kind
    // ContainerDb when technology heuristic kicks in)
    expect(result.model.elements["orders_api"]?.kind).toBe("Container");
    expect(result.model.elements["orders_db"]?.kind).toBe("ContainerDb");
    expect(result.model.elements["orders_db"]?.technology).toBe("PostgreSQL");

    // Explicit relationships preserved with description, technology,
    // and default `Relationship` tag. relation.to references DSL ids.
    const ordersApi = result.model.elements["orders_api"];
    expect(ordersApi?.relations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ to: "orders_crud", description: "HTTP" }),
        expect.objectContaining({ to: "inventory_api", description: "HTTP" }),
        expect.objectContaining({
          to: "fulfillment_api",
          description: "HTTP",
        }),
      ]),
    );
  });

  it("throws with a readable message on DSL parse errors", async () => {
    // A `.dsl` file that doesn't exist — fs.readFile rejects, the
    // loader propagates. (Bad-syntax case is covered by parser-level
    // tests.)
    await expect(load("/nonexistent/path/workspace.dsl")).rejects.toThrow();
  });

  it("expands local !include files before parsing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-include-"));
    await writeFile(
      path.join(dir, "people.dsl"),
      'user = person "User"\n',
      "utf8",
    );
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {
        model {
          !include people.dsl
          api = softwareSystem "API"
          user -> api "uses"
        }
      }`,
      "utf8",
    );

    const result = await load(main);

    expect(result.model.elements.user?.relations[0]).toEqual(
      expect.objectContaining({ to: "api", description: "uses" }),
    );
    expect(result.issues).not.toContainEqual(
      expect.objectContaining({ code: "include-not-expanded" }),
    );
  });

  it("substitutes !const values from a parent file in a nested !include path", async () => {
    // Mirrors the official big-bank-plc sample: the entry file sets a
    // constant, an included file uses it to pick the next include.
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-const-inc-"));
    await mkdir(path.join(dir, "model", "parts"), { recursive: true });
    await writeFile(
      path.join(dir, "model", "systems.dsl"),
      'sys = softwareSystem "Sys" {\n  !include "parts/${PART}"\n}\n',
      "utf8",
    );
    await writeFile(
      path.join(dir, "model", "parts", "details.dsl"),
      '!var NEXT "extra.dsl"\napi = container "API"\n',
      "utf8",
    );
    await writeFile(
      path.join(dir, "model", "parts", "extra.dsl"),
      'db = container "DB" "" "PostgreSQL"\n',
      "utf8",
    );
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `!const PART details.dsl
workspace {
  model {
    !include model/systems.dsl
    sys {
      !include model/parts/\${NEXT}
    }
  }
}
`,
      "utf8",
    );

    const result = await load(main);

    expect(Object.keys(result.model.elements).sort()).toEqual(["api", "db"]);
    expect(result.model.elements.api?.sourceLocation?.file).toBe(
      path.join(dir, "model", "parts", "details.dsl"),
    );
    expect(result.model.elements.db?.sourceLocation?.start.line).toBe(1);
  });

  it("names an !include whose ${CONST} is never declared", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-const-miss-"));
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      'workspace {\n  model {\n    !include "${NOPE}.dsl"\n  }\n}\n',
      "utf8",
    );

    const error = await load(main).catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(IncludeNotFoundError);
    expect((error as IncludeNotFoundError).site.target).toBe("${NOPE}.dsl");
  });

  it("expands local !include directories in stable filename order", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-dir-include-"));
    const modelDir = path.join(dir, "model");
    await mkdir(modelDir);
    await writeFile(
      path.join(modelDir, "01-people.dsl"),
      'user = person "User"\n',
    );
    await writeFile(
      path.join(modelDir, "02-system.dsl"),
      'api = softwareSystem "API"\n',
    );
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {
        model {
          !include model
          user -> api "uses"
        }
      }`,
      "utf8",
    );

    const result = await load(main);

    expect(result.model.elements.user).toBeDefined();
    expect(result.model.elements.api).toBeDefined();
    expect(result.model.elements.user?.relations[0]?.to).toBe("api");
  });
});

describe("structurizrFormat.load — .dsl edge cases", () => {
  const writeAll = async (files: Record<string, string>): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-include-"));
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text, "utf8");
    }
    return path.join(dir, "workspace.dsl");
  };

  it("includes a directory with everything below it, by code unit", async () => {
    const { model } = await load(
      await writeAll({
        "workspace.dsl": "workspace {\n  model {\n    !Include parts\n  }\n}\n",
        "parts/Systems.dsl": 's = softwareSystem "S"\n',
        "parts/_x.dsl": 'x = softwareSystem "X"\n',
        "parts/crm/deep/t.dsl": 't = softwareSystem "T"\n',
        "parts/relations.dsl": "s -> t\n",
        "parts/crm/.hidden.dsl": "nonsense {",
        "parts/.git/config.dsl": "nonsense {",
      }),
    );
    expect(Object.keys(model.elements)).toEqual(["s", "t", "x"]);
    expect(model.elements.s?.relations.map((r) => r.to)).toEqual(["t"]);
  });

  describe.skipIf(!canSymlink)("links in an included directory", () => {
    const withLink = async (target: string, name: string): Promise<string> => {
      const main = await writeAll({
        "workspace.dsl": "workspace {\n  model {\n    !include parts\n  }\n}\n",
        "parts/a.dsl": 'a = softwareSystem "A"\n',
        "shared/b.dsl": 'b = softwareSystem "B"\n',
        "shared/deep/c.dsl": "b -> a\n",
      });
      await symlink(target, path.join(path.dirname(main), "parts", name));
      return main;
    };

    it.each([
      ["a file", "../shared/b.dsl", "x.dsl", []],
      ["a directory", "../shared", "x", ["a"]],
    ])("follows one to %s", async (_, target, name, relations) => {
      const { model } = await load(await withLink(target, name));
      expect(Object.keys(model.elements)).toEqual(["a", "b"]);
      expect(model.elements.b?.relations.map((r) => r.to)).toEqual(relations);
    });

    it.each([
      ["itself", ".", "loop", /include cycle detected: .*parts/],
      ["a directory above", "..", "up", /include cycle detected/],
      ["nothing", "../gone.dsl", "x.dsl", /x\.dsl is a broken symbolic link/],
      ["its own name", "x.dsl", "x.dsl", /x\.dsl is a broken symbolic link/],
    ])("stops at one to %s", async (_, target, name, message) => {
      await expect(load(await withLink(target, name))).rejects.toThrow(message);
    });

    it("reads a directory linked twice both times", async () => {
      const main = await withLink("../shared/deep", "y");
      await symlink("../shared/deep", path.join(path.dirname(main), "parts/z"));
      await symlink(
        "../shared/b.dsl",
        path.join(path.dirname(main), "parts/b.dsl"),
      );
      const { model } = await load(main);
      expect(model.elements.b?.relations).toHaveLength(2);
    });
  });

  it("leaves directives in comments and text blocks alone", async () => {
    const { model } = await load(
      await writeAll({
        "workspace.dsl": `workspace {
  !const PART used
  /*
  !const PART old
  !include old.dsl
  !include there.dsl
  */
  model {
    s = softwareSystem "S" """
      !include old.dsl
      """
    # !include old.dsl
    !include \${PART}.dsl
  }
}
`,
        "there.dsl": '/* x */\nz = softwareSystem "Z"\n',
        "used.dsl": 'u = softwareSystem "U"\n',
      }),
    );
    expect(Object.keys(model.elements)).toEqual(["s", "u"]);
    expect(model.elements.s?.description).toBe("!include old.dsl");
  });

  it("expands a quoted !include target", async () => {
    // A quoted include path exercises stripQuoted's trim + slice path
    // (load.ts:stripQuoted).
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-quoted-"));
    await writeFile(
      path.join(dir, "people.dsl"),
      'user = person "User"\n',
      "utf8",
    );
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {\r\n` +
        `        model {\r\n` +
        `          !include "people.dsl"\r\n` +
        `          api = softwareSystem "API"\r\n` +
        `          user -> api "uses"\r\n` +
        `        }\r\n` +
        `      }\r\n`,
      "utf8",
    );

    const result = await load(main);
    expect(result.model.elements.user).toBeDefined();
    expect(result.model.elements.user?.relations[0]?.to).toBe("api");
  });

  it("leaves a mismatched-quote !include target unstripped", async () => {
    // Value starts with `'` but has no closing `'`, so stripQuoted's
    // quote-pair check fails and it returns the trimmed value verbatim.
    // The literal — including the stray quote — is then used as the
    // include path, so we name the included file to match exactly. No
    // `"` in the name: Windows forbids it in file names.
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-mismatch-"));
    const oddName = `'inc.dsl`;
    await writeFile(path.join(dir, oddName), 'user = person "User"\n', "utf8");
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {\n  model {\n    !include ${oddName}\n  }\n}\n`,
      "utf8",
    );

    const result = await load(main);
    expect(result.model.elements.user).toBeDefined();
  });

  it("preserves CRLF line endings while expanding includes", async () => {
    // Source written with \r\n line endings drives the CRLF branch of
    // expandDslIncludes' per-line walk (load.ts:269).
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-crlf-"));
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {\r\n` +
        `  model {\r\n` +
        `    a = softwareSystem "A"\r\n` +
        `    b = softwareSystem "B"\r\n` +
        `    a -> b "calls"\r\n` +
        `  }\r\n` +
        `}\r\n`,
      "utf8",
    );

    const result = await load(main);
    expect(result.model.elements.a?.relations[0]?.to).toBe("b");
  });

  it("throws on a self-referential !include cycle", async () => {
    // A file that includes itself trips the cycle guard (load.ts:259).
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-cycle-"));
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {\n  model {\n    !include workspace.dsl\n  }\n}\n`,
      "utf8",
    );

    await expect(load(main)).rejects.toThrow(/include cycle detected/);
  });

  it("names the missing !include target, not the workspace that references it", async () => {
    // Regression: the ENOENT of an include used to reach the CLI
    // indistinguishable from a missing entry point, so the diagnostic
    // blamed workspace.dsl — a file that is right there.
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-missing-inc-"));
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {\n  model {\n    !include parts/missing.dsl\n  }\n}\n`,
      "utf8",
    );

    const error = await load(main).catch((error_: unknown) => error_);

    expect(error).toBeInstanceOf(IncludeNotFoundError);
    expect((error as IncludeNotFoundError).site).toEqual({
      missingPath: path.join(dir, "parts", "missing.dsl"),
      target: "parts/missing.dsl",
      includedFrom: main,
      line: 3,
      column: 5,
    });
  });

  it("throws a truncated, readable summary when a .dsl has many parse errors", async () => {
    // A no-break space is no whitespace and no word to the lexer.
    // More than five parse errors exercise the slice(0,5) summary plus
    // the "...and N more" tail and the thrown wrapper
    // (load.ts:488-496).
    const dir = await mkdtemp(path.join(tmpdir(), "aact-struct-parseerr-"));
    const main = path.join(dir, "workspace.dsl");
    await writeFile(
      main,
      `workspace {
  model {
    a =\u00A0person "X"
    b =\u00A0person "Y"
    c =\u00A0person "Z"
    d =\u00A0person "W"
    e =\u00A0person "V"
    f =\u00A0person "U"
    g =\u00A0person "T"
  }
}`,
      "utf8",
    );

    await expect(load(main)).rejects.toThrow(/Failed to parse Structurizr DSL/);
    await expect(load(main)).rejects.toThrow(/and \d+ more\./);
  });
});

describe("structurizrFormat.load — external tag conventions (.dsl)", () => {
  const writeWorkspace = async (tag: string): Promise<string> => {
    const dir = await mkdtemp(path.join(tmpdir(), "aact-ext-"));
    const file = path.join(dir, "workspace.dsl");
    await writeFile(
      file,
      `workspace "W" {
  model {
    app = softwareSystem "App" {
      api = container "API"
    }
    vendor = softwareSystem "Vendor" {
      tags "${tag}"
    }
    api -> vendor "calls"
  }
}
`,
    );
    return file;
  };

  it.each(["External", "external", "External System", "EXTERNAL SYSTEM"])(
    "treats tag %j as external without any config",
    async (tag) => {
      const result = await load(await writeWorkspace(tag));
      expect(result.model.elements["vendor"]?.external).toBe(true);
    },
  );

  it("leaves other tags internal", async () => {
    const result = await load(await writeWorkspace("Existing System"));
    expect(result.model.elements["vendor"]?.external).toBe(false);
  });
});
