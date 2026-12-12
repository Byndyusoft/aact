import { plantumlSyntax } from "../../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../../src/formats/structurizr/syntax";
import type { SourceLocation } from "../../../src/model";
import {
  indentAt,
  insertLinesAfter,
  isWithin,
  replaceRelation,
} from "../../../src/rules/lib/fixText";

const loc = (start: number, end: number, file = "f"): SourceLocation => ({
  file,
  start: { line: 1, col: 1, offset: start },
  end: { line: 1, col: 1, offset: end },
});

const at = (source: string, text: string): SourceLocation => {
  const start = source.indexOf(text);
  return loc(start, start + text.length);
};

describe("indentAt", () => {
  it("reads the indentation of the line holding the location", () => {
    const source = 'x\n  \tContainer(a, "A")\n';
    expect(indentAt(() => source, at(source, "Container"))).toBe("  \t");
  });

  it("is empty without a readable source", () => {
    expect(indentAt(undefined, loc(3, 4))).toBe("");
    expect(indentAt(() => void 0, loc(3, 4))).toBe("");
  });
});

describe("insertLinesAfter", () => {
  it("indents every new line — continuation lines too — like the anchor", () => {
    const source = '  api = container "API"\n';
    const edit = insertLinesAfter(
      at(source, 'api = container "API"'),
      ['x = container "X" {\n    tags "acl"\n}', "api -> x"],
      () => source,
    );
    expect(edit).toMatchObject({
      kind: "insert-after",
      content: '\n  x = container "X" {\n      tags "acl"\n  }\n  api -> x',
    });
  });
});

describe("isWithin", () => {
  it("needs the same file and an enclosed range", () => {
    expect(isWithin(loc(2, 3), loc(0, 5))).toBe(true);
    expect(isWithin(loc(2, 6), loc(0, 5))).toBe(false);
    expect(isWithin(loc(2, 3, "g"), loc(0, 5))).toBe(false);
  });
});

describe("replaceRelation", () => {
  it("keeps a C4-PUML layout macro", () => {
    const source = '  Rel_U(svc, db, "reads", "SQL")\n';
    const edit = replaceRelation(
      {
        to: "db",
        tags: [],
        sourceLocation: at(source, 'Rel_U(svc, db, "reads", "SQL")'),
      },
      "svc",
      "svc",
      "repo",
      { description: "reads" },
      plantumlSyntax,
      () => source,
    );
    expect(edit).toMatchObject({
      kind: "replace",
      content: 'Rel_U(svc, repo, "reads")',
    });
  });

  it("keeps a Structurizr implicit source and indents a tags block", () => {
    const source = '    svc = container "S" {\n      -> db "reads"\n    }\n';
    const edit = replaceRelation(
      { to: "db", tags: [], sourceLocation: at(source, '-> db "reads"') },
      "svc",
      "svc",
      "repo",
      { description: "reads", tags: ["t"] },
      structurizrDslSyntax,
      () => source,
    );
    expect(edit).toMatchObject({
      content: '-> repo "reads" {\n          tags "t"\n      }',
    });
  });

  it("falls back to the plain declaration without the source", () => {
    const edit = replaceRelation(
      { to: "db", tags: [], sourceLocation: loc(0, 3) },
      "svc",
      "svc",
      "repo",
      {},
      plantumlSyntax,
    );
    expect(edit).toMatchObject({ content: 'Rel(svc, repo, "")' });
  });
});
