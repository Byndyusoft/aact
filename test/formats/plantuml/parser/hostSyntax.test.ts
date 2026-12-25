import { parseSource } from "../../../../src/formats/plantuml/parser";
import {
  preParse,
  stripPlantumlNative,
  stripPreprocessorBlocks,
} from "../../../../src/formats/plantuml/parser/preParse";
import { C4PumlLexer } from "../../../../src/formats/plantuml/parser/tokens";

const FILE = "test.puml";

const HEAD = [
  "@startuml",
  "!include <C4/C4_Container>",
  'Container(a, "A", "Go")',
  'Container(b, "B", "Go")',
];

const puml = (...body: string[]): string =>
  [...HEAD, ...body, "@enduml", ""].join("\n");

/** Parse and assert the result is clean; returns the result. */
const parseClean = (src: string) => {
  const result = parseSource(src, FILE);
  expect(result.parseErrors).toEqual([]);
  return result;
};

/** The original-file text at an element's `sourceLocation` — every
 *  surviving AST offset must still point into the file as written. */
const declarationAt = (src: string, alias: string): string => {
  const loc = parseClean(src).model.elements[alias]?.sourceLocation;
  return loc ? src.slice(loc.start.offset, loc.end.offset) : "";
};

describe("PlantUML host syntax — notes", () => {
  it.each([
    ["note right of a / end note", ["note right of a", "  body (", "end note"]],
    ["note as N1 / endnote", ["note as N1", "  Rel(", "endnote"]],
    ["hnote over a / end hnote", ["hnote over a", "  text", "end hnote"]],
  ])("strips a multi-line %s block", (_name, block) => {
    const src = puml(...block, 'Rel(a, b, "x")');
    const result = parseClean(src);
    expect(result.model.elements.a?.relations.map((r) => r.to)).toEqual(["b"]);
    expect(preParse(src, FILE).text).toHaveLength(src.length);
  });

  it("keeps one-line notes one line", () => {
    const src = puml(
      "note right of a : short",
      'note "floating" as N2',
      'Container(c, "C")',
    );
    expect(parseClean(src).model.elements.c).toBeDefined();
  });

  it("blanks only the opener when a block note never closes", () => {
    const out = stripPlantumlNative('note left of a\nContainer(c, "C")\n');
    expect(out).toContain('Container(c, "C")');
    expect(out).not.toContain("note");
  });

  it("keeps offsets aligned after a note block", () => {
    expect(
      declarationAt(
        puml(
          "note right of a",
          "  ünïcödé 🚀",
          "end note",
          'Container(c, "C")',
        ),
        "c",
      ),
    ).toMatch(/^\w+\(c,/u);
  });
});

describe("PlantUML host syntax — grouping blocks", () => {
  it('strips `together {` and `package "X" {` with their closing brace', () => {
    const src = puml(
      "together {",
      '  Container(c, "C")',
      "}",
      'package "X" {',
      '  Container(d, "D")',
      "}",
      'Rel(a, b, "x")',
    );
    const result = parseClean(src);
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("keeps C4 boundaries nested inside and around a grouping block", () => {
    const src = puml(
      'System_Boundary(s, "S") {',
      '  rectangle "group" {',
      '    Container(c, "C", "Go", "has } and { in a string")',
      '    Container_Boundary(inner, "Inner") {',
      '      Container(d, "D")',
      "    }",
      "  }",
      "}",
    );
    const result = parseClean(src);
    expect(result.model.boundaries.s?.elementNames).toEqual(["c"]);
    expect(result.model.boundaries.s?.boundaryNames).toEqual(["inner"]);
    expect(result.model.boundaries.inner?.elementNames).toEqual(["d"]);
    expect(declarationAt(src, "d")).toMatch(/^\w+\(d,/u);
  });

  it("strips a UML class body entirely", () => {
    const src = puml("class Foo {", "  +field: String", "  {method}", "}");
    expect(Object.keys(parseClean(src).model.elements)).toEqual(["a", "b"]);
  });

  it("blanks only the opener when a class body never closes", () => {
    const out = stripPlantumlNative("class Foo {\n  x\n");
    expect(out).toBe("           \n  x\n");
  });
});

describe("PlantUML host syntax — legend and text blocks", () => {
  it("strips a legend body", () => {
    const src = puml("legend right", "  Rel(foo", "  stuff", "endlegend");
    expect(Object.keys(parseClean(src).model.elements)).toEqual(["a", "b"]);
  });

  it("strips multi-line title / header / footer blocks", () => {
    const src = puml(
      "title",
      "  Big (title",
      "end title",
      "center header",
      "  head",
      "endheader",
      "right footer page 1",
      "footer",
      "  foot",
      "end footer",
    );
    expect(Object.keys(parseClean(src).model.elements)).toEqual(["a", "b"]);
  });
});

describe("PlantUML host syntax — C4 stdlib procedures", () => {
  it.each(["setIndex(5)", "increment()", "SHOW_INDEX()", "Boundary_End()"])(
    "ignores the statement %s",
    (statement) => {
      const src = puml(statement, 'RelIndex(increment(), a, b, "x")');
      expect(parseClean(src).model.elements.a?.relations).toHaveLength(1);
    },
  );
});

describe("PlantUML host syntax — trailing comments", () => {
  it("treats `'` after a macro call as a comment even with an apostrophe", () => {
    const src = puml(
      `Rel(a, b, "x") ' it's async`,
      `Rel(b, a, "y") ' don't $x - 1 'quoted'`,
      'Rel(a, b, "z", $index=Index()-1)',
    );
    const result = parseClean(src);
    expect(
      result.model.elements.a?.relations.map((r) => r.description),
    ).toEqual(["x", "z"]);
    expect(
      result.model.elements.b?.relations.map((r) => r.description),
    ).toEqual(["y"]);
  });

  it("still lexes single-quoted strings in argument position", () => {
    const src = puml(
      "Rel(a, b, 'Uses', $tags='async')",
      String.raw`Container(c, 'C', 'Go', 'it\'s') ' trailing`,
    );
    const result = parseClean(src);
    expect(result.model.elements.a?.relations[0]?.description).toBe("Uses");
    expect(result.model.elements.a?.relations[0]?.tags).toEqual(["async"]);
    expect(result.model.elements.c?.technology).toBe("Go");
  });

  it("does not lex a quote at the start of input as a string", () => {
    const lex = C4PumlLexer.tokenize("'a' Container");
    expect(lex.tokens.map((t) => t.tokenType.name)).toEqual([]);
  });
});

describe("PlantUML host syntax — preprocessor blocks", () => {
  it("does not leak !procedure bodies as phantom elements", () => {
    const src = puml(
      "!procedure $svc($alias, $label)",
      '  Container($alias, $label, "Go")',
      "!endprocedure",
      "!unquoted function Twice($x)",
      "  !return $x + $x",
      "!endfunction",
      "!function $one() !return 1",
      "!definelong LONG(x)",
      '  Container(x, "X")',
      "!enddefinelong",
      'Container(c, "C")',
    );
    const result = parseClean(src);
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "a",
      "b",
      "c",
    ]);
    const messages = result.preParseIssues.map((i) => i.message);
    expect(messages.filter((m) => m.includes("not expanded"))).toHaveLength(3);
    expect(messages.some((m) => m.startsWith("`!procedure`"))).toBe(true);
    expect(messages.some((m) => m.startsWith("`!definelong`"))).toBe(true);
    expect(declarationAt(src, "c")).toMatch(/^\w+\(c,/u);
  });

  it("keeps only the first branch of !if / !else and reports it once", () => {
    const src = puml(
      "!if (%true())",
      'Container(c, "C")',
      "!ifdef NESTED",
      'Container(n, "N")',
      "!endif",
      "!elseif ($x == 1)",
      'Container(d, "D")',
      "!ifndef GUARD",
      'Container(e, "E")',
      "!else",
      'Container(f, "F")',
      "!endif",
      "!else",
      'Container(g, "G")',
      "!endif",
      'Container(h, "H")',
    );
    const result = parseClean(src);
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "a",
      "b",
      "c",
      "h",
      "n",
    ]);
    const ifIssues = result.preParseIssues.filter((i) =>
      i.message.includes("!if"),
    );
    expect(ifIssues).toHaveLength(1);
    expect(ifIssues[0].range.start.line).toBe(HEAD.length + 6);
  });

  it("keeps an !if without !else silently", () => {
    const result = parseClean(
      puml("!ifndef GUARD", "!define GUARD", 'Container(c, "C")', "!endif"),
    );
    expect(result.model.elements.c).toBeDefined();
    expect(result.preParseIssues).toEqual([]);
  });

  it("reports an unterminated !procedure at its header line", () => {
    const { text, issues } = stripPreprocessorBlocks(
      '!procedure $p()\nContainer(c, "C")\n',
      FILE,
    );
    expect(text).toContain('Container(c, "C")');
    expect(issues).toHaveLength(1);
    expect(issues[0].range.start.line).toBe(1);
    expect(issues[0].range.end.line).toBe(1);
  });
});

describe("PlantUML host syntax — byte-order mark", () => {
  it("parses a file that starts with a UTF-8 BOM without moving offsets", () => {
    const src = `\uFEFF${puml('Container(c, "C")')}`;
    expect(declarationAt(src, "c")).toMatch(/^\w+\(c,/u);
  });

  it("treats a BOM before a line-leading directive as whitespace", () => {
    const src = `\uFEFF!include <C4/C4_Container>\n@startuml\nContainer(c, "C")\n@enduml\n`;
    const result = parseClean(src);
    expect(result.model.elements.c).toBeDefined();
    expect(preParse(src, FILE).text).toHaveLength(src.length);
  });

  it("lexes a stray BOM as whitespace", () => {
    const lex = C4PumlLexer.tokenize("\uFEFFContainer");
    expect(lex.errors).toEqual([]);
    expect(lex.tokens[0]?.startOffset).toBe(1);
  });
});

describe("PlantUML loader — astral characters", () => {
  it("strips deployment blocks at the right offsets after an emoji", () => {
    const src = puml(
      'Container(c, "C 🚀🚀")',
      'Deployment_Node(n, "N") {',
      "}",
      'Container(d, "D")',
    );
    expect(declarationAt(src, "d")).toMatch(/^\w+\(d,/u);
  });

  it("trims a second diagram at the right offset after an emoji", () => {
    const src = `${puml('Container(c, "🚀")')}@startuml\nContainer(z, "Z")\n@enduml\n`;
    const result = parseClean(src);
    expect(result.model.elements.z).toBeUndefined();
    expect(result.model.elements.c).toBeDefined();
  });
});

describe("PlantUML loader — Unicode aliases", () => {
  it("accepts Cyrillic and accented aliases", () => {
    const result = parseClean(
      puml('Container(заказы, "Заказы")', 'Rel(заказы, café_api, "x")'),
    );
    expect(result.model.elements["заказы"]?.relations[0]?.to).toBe("café_api");
  });
});

describe("host syntax in CRLF files", () => {
  // Line regexes ran on `split("\n")` lines that still end in `\r`, so a
  // CRLF `skinparam` / `title` block reached the lexer and failed.
  const body = [
    "skinparam linetype ortho",
    "hide stereotype",
    "title",
    "  Orders",
    "end title",
    "note right of a",
    "  body",
    "end note",
    "!procedure $svc($alias)",
    '  Container($alias, "x")',
    "!endprocedure",
    "together {",
    '  Container(c, "C", "Go")',
    "}",
  ];

  it("parses the same model as the LF file, at the same offsets", () => {
    const lf = puml(...body);
    const crlf = lf.replaceAll("\n", "\r\n");
    const a = parseSource(lf, FILE);
    const b = parseSource(crlf, FILE);
    expect(b.parseErrors).toEqual([]);
    expect(Object.keys(b.model.elements).toSorted()).toEqual(
      Object.keys(a.model.elements).toSorted(),
    );
    const c = b.model.elements.c.sourceLocation!;
    expect(crlf.slice(c.start.offset, c.end.offset)).toBe(
      'Container(c, "C", "Go")',
    );
  });
});

describe("PlantUML host syntax — shorthand elements", () => {
  it.each([
    "[Legacy job]",
    "[Legacy job] as job",
    "[Legacy job] --> a",
    '() "iface"',
    "() iface as i",
    ":actor:",
    ":main actor: as x",
    ":actor: --> a",
    "(use case)",
    "(use case) as uc",
    "(use case) <<tag>>",
    "(use case) --> a",
    "(use case)--> a : x",
    "a --> (use case)",
    '"some-->thing" --> a',
    'x "1" --> a',
    "restore $x",
  ])("skips `%s`", (line) => {
    const { model } = parseClean(puml(line, 'Rel(a, b, "x")'));
    expect(Object.keys(model.elements)).toEqual(["a", "b"]);
    expect(model.elements.a.relations).toHaveLength(1);
  });

  it.each([
    "wibble a",
    "$x = 5",
    "a (-- b",
    'a "1" "2" --> b',
    "(a, b)",
    '(a, "b") --> c',
    "(a) b",
    "Contaner(a)",
    "Contaner(a) --> b",
    'Contaner(a, "A") -- b',
    "Contaner (a) as b",
    'Contaner(c, "C ==> D")',
    "restored",
  ])("still reports `%s`", (line) => {
    const { parseErrors } = parseSource(puml(line), FILE);
    expect(parseErrors[0]).toMatchObject({ line: 5, column: 1 });
  });
});
