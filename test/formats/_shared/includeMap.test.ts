import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import { join } from "pathe";

import {
  describeParseErrorAt,
  joinPieces,
  parseErrorPosition,
} from "../../../src/formats/_shared/includeMap";
import { load as loadPuml } from "../../../src/formats/plantuml/load";
import { load as loadDsl } from "../../../src/formats/structurizr/load";

// Locals `!include`s are inlined before parsing; every location must
// still point at the file and position the construct came from, or
// `--fix` splices edits into the wrong file at the wrong offset.
describe("SourceLocations across !include", () => {
  it("PlantUML: elements keep their own file, line and offset", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aact-inc-puml-"));
    await mkdir(join(dir, "sub"));
    const common = 'Person(user, "User")\r\nSystem_Ext(stripe, "Stripe")\r\n';
    const db = 'ContainerDb(orders_db, "Orders DB")\n';
    const main = [
      "@startuml",
      "!include ./common.puml",
      'Container(orders, "Orders")',
      "!include sub/db.puml",
      'Rel(orders, orders_db, "reads")',
      "@enduml",
      "",
    ].join("\n");
    await writeFile(join(dir, "common.puml"), common);
    await writeFile(join(dir, "sub", "db.puml"), db);
    await writeFile(join(dir, "main.puml"), main);

    const { model } = await loadPuml(join(dir, "main.puml"));

    const stripe = model.elements.stripe.sourceLocation!;
    expect(stripe.file).toBe(join(dir, "common.puml"));
    expect(stripe.start).toMatchObject({ line: 2, col: 1 });
    expect(common.slice(stripe.start.offset, stripe.end.offset)).toBe(
      'System_Ext(stripe, "Stripe")',
    );

    const ordersDb = model.elements.orders_db.sourceLocation!;
    expect(ordersDb.file).toBe(join(dir, "sub", "db.puml"));
    expect(db.slice(ordersDb.start.offset, ordersDb.end.offset)).toBe(
      'ContainerDb(orders_db, "Orders DB")',
    );

    const rel = model.elements.orders.relations[0].sourceLocation!;
    expect(rel.file).toBe(join(dir, "main.puml"));
    expect(rel.start.line).toBe(5);
    expect(main.slice(rel.start.offset, rel.end.offset)).toBe(
      'Rel(orders, orders_db, "reads")',
    );
  });

  it("Structurizr DSL: an included file's elements point into that file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aact-inc-dsl-"));
    const people = 'user = person "User"\n';
    const main = [
      "workspace {",
      "  model {",
      "    !include people.dsl",
      '    api = softwareSystem "API"',
      '    user -> api "uses"',
      "  }",
      "}",
      "",
    ].join("\n");
    await writeFile(join(dir, "people.dsl"), people);
    await writeFile(join(dir, "workspace.dsl"), main);

    const { model } = await loadDsl(join(dir, "workspace.dsl"));

    const user = model.elements.user.sourceLocation!;
    expect(user.file).toBe(join(dir, "people.dsl"));
    expect(user.start.line).toBe(1);
    const rel = model.elements.user.relations[0].sourceLocation!;
    expect(rel.file).toBe(join(dir, "workspace.dsl"));
    expect(main.slice(rel.start.offset, rel.end.offset)).toContain(
      'user -> api "uses"',
    );
  });

  it("leaves locations untouched when nothing is included", async () => {
    const dir = await mkdtemp(join(tmpdir(), "aact-inc-none-"));
    const main = '@startuml\nContainer(a, "A")\n@enduml\n';
    await writeFile(join(dir, "main.puml"), main);
    const { model } = await loadPuml(join(dir, "main.puml"));
    const a = model.elements.a.sourceLocation!;
    expect(main.slice(a.start.offset, a.end.offset)).toBe('Container(a, "A")');
  });
});

describe("describeParseErrorAt", () => {
  const entry = "/p/main.puml";
  const inc = "/p/inc/a.puml";
  const source = joinPieces(entry, [
    { text: "@startuml\n", file: entry, offset: 0, line: 1 },
    { text: "x\n", file: inc, offset: 0, line: 1 },
    { text: "  bad(\n", file: inc, offset: 2, line: 2 },
    { text: "@enduml\n", file: entry, offset: 30, line: 3 },
  ]);

  it("names the included file and its own line", () => {
    expect(describeParseErrorAt(entry, source, { line: 3, column: 3 })).toBe(
      `${inc}:2:3`,
    );
  });

  it("keeps a bare line:column for the entry file", () => {
    expect(describeParseErrorAt(entry, source, { line: 4, column: 1 })).toBe(
      "3:1",
    );
  });

  it("prints ? for a missing or NaN position", () => {
    expect(
      describeParseErrorAt(entry, source, { line: 2, column: Number.NaN }),
    ).toBe("2:?");
    expect(describeParseErrorAt(entry, source, {})).toBe("?:?");
  });

  it("treats chevrotain 13's -1 marker as an unknown position", () => {
    expect(describeParseErrorAt(entry, source, { line: -1, column: -1 })).toBe(
      "?:?",
    );
    expect(parseErrorPosition(entry, source, { line: -1, column: 4 })).toEqual({
      file: entry,
    });
  });

  it("is a no-op without includes", () => {
    const plain = joinPieces(entry, [{ text: "a\nb\n", file: entry }]);
    expect(describeParseErrorAt(entry, plain, { line: 2, column: 1 })).toBe(
      "2:1",
    );
  });
});

describe("parseErrorPosition", () => {
  const entry = "/p/main.puml";
  const inc = "/p/inc/a.puml";
  const source = joinPieces(entry, [
    { text: "@startuml\n", file: entry, offset: 0, line: 1 },
    { text: "  bad(\n", file: inc, offset: 0, line: 7 },
  ]);

  it("maps the position into the included file", () => {
    expect(parseErrorPosition(entry, source, { line: 2, column: 3 })).toEqual({
      file: inc,
      line: 7,
      column: 3,
    });
  });

  it("falls back to the entry file without a usable position", () => {
    expect(
      parseErrorPosition(entry, source, { line: 1, column: Number.NaN }),
    ).toEqual({ file: entry });
    expect(parseErrorPosition(entry, source, {})).toEqual({ file: entry });
  });
});
