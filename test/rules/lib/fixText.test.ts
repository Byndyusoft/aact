import { plantumlSyntax } from "../../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../../src/formats/structurizr/syntax";
import type { SourceLocation } from "../../../src/model";
import {
  indentAt,
  insertLinesAfter,
  replaceRelation,
} from "../../../src/rules/lib/fixText";
import { isWithin } from "../../../src/rules/lib/sourceOrder";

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
        description: "reads",
        technology: "SQL",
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

describe("replaceRelation — in place vs regenerated", () => {
  const source =
    'BiRel(svc, ext, "sync", "gRPC", $link="https://x", $tags="t")\n';
  const rel = {
    to: "ext",
    description: "sync",
    technology: "gRPC",
    tags: ["t"],
    sourceLocation: at(source, source.trimEnd()),
  };

  it("edits only the endpoint, keeping BiRel when asked", () => {
    const edit = replaceRelation(
      rel,
      "svc",
      "acl",
      "ext",
      { description: "sync", technology: "gRPC", tags: rel.tags },
      plantumlSyntax,
      () => source,
      { keepBidirectional: true },
    );
    expect(edit).toMatchObject({
      content: 'BiRel(acl, ext, "sync", "gRPC", $link="https://x", $tags="t")',
    });
  });

  it("accepts legacy string tags", () => {
    const edit = replaceRelation(
      rel,
      "svc",
      "acl",
      "ext",
      { description: "sync", technology: "gRPC", tags: "t" },
      plantumlSyntax,
      () => source,
    );
    expect(edit).toMatchObject({
      content: 'Rel(acl, ext, "sync", "gRPC", $link="https://x", $tags="t")',
    });
  });

  it("regenerates the declaration when the change can't be made in place", () => {
    const edit = replaceRelation(
      rel,
      "svc",
      "acl",
      "ext",
      { description: "sync", technology: "gRPC", tags: ["other"] },
      plantumlSyntax,
      () => source,
    );
    expect(edit).toMatchObject({
      content: 'Rel(acl, ext, "sync", "gRPC", $tags="other")',
    });
  });
});
