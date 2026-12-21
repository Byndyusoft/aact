import { parseSource } from "../../../../src/formats/plantuml/parser";
import {
  collectMacroDefinitions,
  extractAttachedProperties,
  extractSimpleConstants,
  MAX_BRACE_DEPTH,
  preParse,
  singleQuotedArgEnd,
  stripBlockComments,
  stripDeploymentBlocks,
  stripMacroCalls,
  stripOpaqueMacros,
  stripPlantumlNative,
  unterminatedBlockComment,
} from "../../../../src/formats/plantuml/parser/preParse";
import type { Element } from "../../../../src/model";
import { timeBudget } from "../../../helpers/timeBudget";

const FILE = "test.puml";

const puml = (...body: string[]): string =>
  ["@startuml", ...body, "@enduml", ""].join("\n");

const parseClean = (src: string) => {
  const result = parseSource(src, FILE);
  expect(result.parseErrors).toEqual([]);
  return result;
};

const elements = (src: string): Record<string, Element> =>
  parseClean(src).model.elements;

/** Source text at a model node's location: it must still point at the
 *  declaration as written. */
const textAt = (
  src: string,
  loc: { start: { offset: number }; end: { offset: number } } | undefined,
): string => (loc ? src.slice(loc.start.offset, loc.end.offset) : "");

describe("PUML block comments", () => {
  it("blanks a block comment whose closer sits on its own line", () => {
    const src = puml(
      'Container(a, "A", "Java")',
      "/'",
      'Container(old, "Old service", "Cobol")',
      "'/",
      'Container(b, "B", "Go")',
    );
    expect(Object.keys(elements(src)).toSorted()).toEqual(["a", "b"]);
  });

  it("blanks a block comment opened mid-line", () => {
    const src = puml(
      'Container(a, "A") /\' trailing',
      "  ' still comment",
      'Container(ghost, "Ghost")',
      "'/",
      'Container(b, "B")',
    );
    const els = elements(src);
    expect(Object.keys(els).toSorted()).toEqual(["a", "b"]);
    expect(textAt(src, els.b.sourceLocation)).toBe('Container(b, "B")');
  });

  it("preserves length and line breaks", () => {
    const src = "a /' x\r\ny '/ b\n";
    const out = stripBlockComments(src);
    expect(out).toHaveLength(src.length);
    expect(out).toBe("a     \r\n     b\n");
  });

  it("ignores `/'` inside strings, line comments and directive strings", () => {
    const src = [
      `Container(a, "/' not a comment")`,
      "' see /' below",
      String.raw`!$x = '//' + "\"`,
      'Container(b, "B")',
      "",
    ].join("\n");
    expect(stripBlockComments(src)).toBe(src);
  });

  it("does not act on AddProperty inside a block comment", () => {
    const src = puml("/'", 'AddProperty("k", "v")', "'/", 'Container(a, "A")');
    expect(elements(src).a.properties).toBeUndefined();
  });

  it("reports an unterminated block comment once, in linear time", () => {
    const src = `@startuml\nContainer(a, "A")\n${"/' x\n".repeat(50_000)}`;
    const started = performance.now();
    const result = parseSource(src, FILE);
    expect(performance.now() - started).toBeLessThan(timeBudget(3000));
    expect(result.parseErrors).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/Unterminated block comment/),
        line: 3,
        column: 1,
      }),
    ]);
    expect(unterminatedBlockComment("a /' b '/")).toBeUndefined();
  });
});

describe("PUML single quotes", () => {
  it("treats an apostrophe after a comma as a comment when it is no argument", () => {
    const src = puml(
      "Container(b, \"B\", ' it's the runtime",
      '  "Go",',
      '  "desc")',
      'Container(c, "C")',
    );
    const els = elements(src);
    expect(els.b).toMatchObject({ technology: "Go", description: "desc" });
    expect(els.c).toBeDefined();
  });

  it("finds the end of a single-quoted argument only before `,` or `)`", () => {
    expect(singleQuotedArgEnd("f(a, 'x')", 5)).toBe(7);
    expect(singleQuotedArgEnd("f(a, 'x' y)", 5)).toBe(-1);
    expect(singleQuotedArgEnd("f(a 'x')", 4)).toBe(-1);
    expect(singleQuotedArgEnd("f(a, 'x\n')", 5)).toBe(-1);
    expect(singleQuotedArgEnd(String.raw`f(a, 'it\'s')`, 5)).toBe(11);
    expect(singleQuotedArgEnd("f(a, 'x", 5)).toBe(-1);
    expect(singleQuotedArgEnd("'x'", 0)).toBe(-1);
  });
});

describe("PUML host syntax blocks", () => {
  it.each([
    [
      "skinparam block",
      ["skinparam rectangle {", "  BackgroundColor #EEE", "}"],
    ],
    [
      "style block",
      ["<style>", "rectangle {", "  FontColor red", "}", "</style>"],
    ],
    ["one-line style", ["<style> rectangle { FontColor red } </style>"]],
    ["sprite block", ["sprite $box [8x4/16] {", "FFFF", "FFFF", "}"]],
    ["one-line sprite", ["sprite $bug [15x15/16z] PKzR2i0m2BFMi15p__FEjQ"]],
    [
      "layout direction",
      ["left to right direction", "top to bottom direction"],
    ],
    [
      "native arrows",
      ["a -[hidden]-> b", "a --> b : x", "a .. b", '"x y" <-- b', "a ->b"],
    ],
    ["native elements", ['rectangle "x" as y', "queue q", "node n"]],
    [
      "directives",
      [
        "set separator none",
        "allowmixing",
        "newpage",
        "remove @unlinked",
        "mainframe Hello",
        "url of a is [[https://x]]",
        "%version()",
      ],
    ],
    ["caption block", ["caption", "  done", "endcaption"]],
    ["ref block", ["ref over a, b", "  This spans", "end ref"]],
    ["sequence flow", ["activate a", "== Phase ==", "...", "end"]],
  ])("strips %s", (_name, block) => {
    const src = puml('Container(a, "A")', ...block, 'Container(b, "B")');
    const els = elements(src);
    expect(textAt(src, els.b.sourceLocation)).toBe('Container(b, "B")');
  });

  it("keeps a continuation line that starts with a native keyword", () => {
    const src = puml(
      'Person(actor, "User")',
      'Container(api, "API")',
      "Rel(",
      '  actor, api, "Uses")',
    );
    expect(elements(src).actor.relations[0]).toMatchObject({ to: "api" });
  });

  it("keeps the macro calls `Component(` / `Node(` out of the element keywords", () => {
    const src = puml('Component(c, "C")');
    expect(stripPlantumlNative(src)).toBe(src);
  });

  it("keeps notes line-leading — `note` inside labels survives", () => {
    const src = puml(
      'Container(a, "A", "Java", "Keynote service")',
      'Container(b, "B", "Go", "renders the end note")',
    );
    expect(elements(src).a.description).toBe("Keynote service");
  });
});

describe("PUML preprocessor", () => {
  it("blanks `!while` / `!foreach` bodies with an info issue", () => {
    const src = puml(
      "!$i = 0",
      "!while $i < 3",
      'Container($i, "Worker")',
      "!$i = $i + 1",
      "!endwhile",
      '!foreach $svc in ["a", "b"]',
      "!foreach $x in [1]",
      "!endfor",
      "Container($svc, $svc)",
      "!endfor",
      'Container(a, "A")',
    );
    const result = parseClean(src);
    expect(Object.keys(result.model.elements)).toEqual(["a"]);
    expect(result.preParseIssues.map((i) => i.message)).toEqual([
      expect.stringMatching(/`!while` loop body/),
      expect.stringMatching(/`!foreach` loop body/),
    ]);
  });

  it("leaves an unclosed loop opener alone", () => {
    const src = puml("!while $i < 3", 'Container(a, "A")');
    expect(Object.keys(elements(src))).toEqual(["a"]);
  });

  it("takes literal constants and concatenations of them, and `?=` only when unset", () => {
    const constants = extractSimpleConstants(
      [
        '!$tech = "Java"',
        '!$tech ?= "Go"',
        '!$other ?= "Go"',
        "!$n = 3",
        "!$i = $i + 1",
        '!$tech2 = "a" + "b"',
        '!define DB "PostgreSQL"',
        "!define WORD Node.js",
        '!define CALL %getenv("X")',
        "!$single = 'x'",
      ].join("\n"),
    );
    expect(Object.fromEntries(constants)).toEqual({
      $tech: "Java",
      $tech2: "ab",
      $other: "Go",
      $n: "3",
      DB: "PostgreSQL",
      WORD: "Node.js",
      $single: "x",
    });
  });

  it("forgets a constant reassigned to an expression it cannot evaluate", () => {
    const constants = extractSimpleConstants(
      [
        '!$t = "Java"',
        "!$t = $t + $unknown",
        "!define D x",
        "!define D %f()",
      ].join("\n"),
    );
    expect(constants.size).toBe(0);
  });

  it("blanks calls to user-defined procedures and !define macros", () => {
    const src = puml(
      "!procedure Svc($a, $l)",
      'Container($a, $l, "Java")',
      "!endprocedure",
      "!define SVC(a,l) Container(a, l)",
      'Svc(orders, "Orders")',
      'SVC(billing, "Billing (main)")',
      "Group(g) {",
      '  Container(inner, "Inner")',
      "}",
      "!procedure Group($a)",
      "!endprocedure",
      'Container(b, "B")',
    );
    const result = parseClean(src);
    expect(Object.keys(result.model.elements).toSorted()).toEqual([
      "b",
      "inner",
    ]);
    expect(
      result.preParseIssues.filter((i) => /user-defined macro/.test(i.message)),
    ).toHaveLength(3);
  });

  it("never treats C4, deployment or opaque macros as user macros", () => {
    const names = collectMacroDefinitions(
      [
        "!unquoted procedure Container($alias)",
        "!procedure Rel_($a)",
        "!procedure Node($a)",
        "!procedure LAYOUT_TOP_DOWN()",
        "!function $helper($x)",
        "!procedure Mine()",
      ].join("\n"),
    );
    expect([...names].toSorted()).toEqual(["$helper", "Mine"]);
  });

  it("leaves an unbalanced user macro call alone", () => {
    const src = "Mine(a,\n";
    expect(stripMacroCalls(src, new Set(["Mine"]), FILE).text).toBe(src);
    expect(stripMacroCalls(src, new Set(), FILE).issues).toEqual([]);
  });
});

describe("PUML opaque and deployment macros", () => {
  it("balances opaque macro parens outside strings", () => {
    const src = puml(
      'UpdateRelStyle($lineColor="red", $legendText="smile :)")',
      'Person(u, "User")',
    );
    expect(Object.keys(elements(src))).toEqual(["u"]);
  });

  it("keeps a statement after an opaque call on the same line", () => {
    const src = 'AddRelTag("x") Container(a, "A")\n';
    expect(stripOpaqueMacros(src)).toBe(`${" ".repeat(15)}Container(a, "A")\n`);
  });

  it("never matches `Node (` inside a string", () => {
    const src = puml(
      'Container(api, "API", "Node (Express)", "Runs on Node (v18)")',
      'Container(b, "B", "Go", "Edge_Node(x) {json}")',
    );
    const result = parseClean(src);
    expect(result.model.elements.api).toMatchObject({
      technology: "Node (Express)",
      description: "Runs on Node (v18)",
    });
    expect(result.preParseIssues).toEqual([]);
  });

  it("strips a deployment node with a brace body containing strings", () => {
    const src = puml(
      'Deployment_Node(dn, "DN", "has } brace") {',
      '  Container(x, "X")',
      "}",
      'Container(a, "A")',
    );
    const { text, issues } = stripDeploymentBlocks(src, FILE);
    expect(text).not.toMatch(/Container\(x/);
    expect(text).toContain('Container(a, "A")');
    expect(issues).toHaveLength(1);
  });
});

describe("PUML arguments", () => {
  it("falls back to named mandatory arguments", () => {
    const src = puml(
      'Container($alias=a, $label="A", $techn="Java")',
      'Container(b, $label="B")',
      'Boundary($alias=bd, $label="BD") {',
      "}",
      'Rel($from=a, $to=b, $label="calls")',
    );
    const result = parseClean(src);
    expect(result.model.elements.a).toMatchObject({
      label: "A",
      technology: "Java",
    });
    expect(result.model.elements.b.label).toBe("B");
    expect(result.model.boundaries.bd.label).toBe("BD");
    expect(result.model.elements.a.relations[0]).toMatchObject({
      to: "b",
      description: "calls",
    });
  });

  it("joins unquoted multi-token arguments", () => {
    const src = puml(
      "Container(api, API, Node.js)",
      String.raw`Container(c2, Container 2, Java\nEE)`,
    );
    const els = elements(src);
    expect(els.api).toMatchObject({ label: "API", technology: "Node.js" });
    expect(els.c2).toMatchObject({
      label: "Container 2",
      technology: "Java\nEE",
    });
    expect(textAt(src, els.c2.sourceLocation)).toBe(
      String.raw`Container(c2, Container 2, Java\nEE)`,
    );
  });

  it("accepts builtins as values and `C4Version()` as a statement", () => {
    const src = puml(
      'Container(a, "A", %version())',
      'Container(b, "B", "x", $descr=%date("yyyy"))',
      "C4Version()",
    );
    const els = elements(src);
    expect(els.a.technology).toBeUndefined();
    expect(els.b.description).toBe("");
  });

  it("supports a boundary without a body", () => {
    const src = puml('Boundary(empty, "Empty")', 'Container(z, "Z")');
    const result = parseClean(src);
    expect(result.model.boundaries.empty.elementNames).toEqual([]);
    expect(textAt(src, result.model.boundaries.empty.sourceLocation)).toBe(
      'Boundary(empty, "Empty")',
    );
  });
});

describe("PUML generic Rel_", () => {
  const rel = (...lines: string[]) => {
    const src = puml('Container(a, "A")', 'Container(b, "B")', ...lines);
    return parseClean(src).model.elements.a.relations;
  };

  it("reads (from, to, label, direction)", () => {
    expect(rel('Rel_(a, b, "label", "-UP->>")')[0]).toMatchObject({
      to: "b",
      description: "label",
      technology: undefined,
    });
  });

  it("reads (from, to, label, techn, direction)", () => {
    expect(rel('Rel_(a, b, "label", "HTTP", "-DOWN->>")')[0]).toMatchObject({
      to: "b",
      technology: "HTTP",
    });
  });

  it("reads the dynamic forms with a leading index", () => {
    const rels = rel(
      'Rel_(Index(), a, b, "first", "-UP->>")',
      'Rel_(7, a, b, "second", "HTTP", "o-RIGHT-o")',
      'Rel_("pre", a, b, "third", "+--+")',
    );
    expect(rels.map((r) => [r.description, r.technology, r.order])).toEqual([
      ["first", undefined, undefined],
      ["second", "HTTP", 7],
      ["third", undefined, undefined],
    ]);
  });

  it("keeps a short Rel_ as plain positionals", () => {
    expect(rel("Rel_(a, b)")[0]).toMatchObject({ to: "b" });
  });
});

describe("PUML property tables", () => {
  it.each([
    "Rel_D(a, b)",
    "Rel_Back_U(a, b)",
    "BiRel_L(a, b)",
    "RelIndex_R(1, a, b)",
    'Rel_(a, b, "x", "-->")',
  ])("attaches AddProperty to %s", (macro) => {
    const map = extractAttachedProperties(
      ['AddProperty("k", "v")', macro, 'Container(c, "C")'].join("\n"),
    );
    expect([...map.keys()]).toEqual([2]);
  });
});

describe("PUML nesting limits", () => {
  it("reports boundaries nested too deeply instead of overflowing", () => {
    const depth = MAX_BRACE_DEPTH + 1;
    const src = puml(
      ...Array.from({ length: depth }, (_, i) => `Boundary(b${i}, "B") {`),
      ...Array.from({ length: depth }, () => "}"),
    );
    const result = parseSource(src, FILE);
    expect(result.parseErrors).toEqual([
      expect.objectContaining({
        message: expect.stringMatching(/nested too deeply/),
      }),
    ]);
  });

  it("reports other nesting that overflows the parser stack", () => {
    const depth = 20_000;
    const src = puml(
      `Container(a, "A", ${"f(".repeat(depth)}${")".repeat(depth)})`,
    );
    const result = parseSource(src, FILE);
    expect(result.parseErrors[0]?.message).toMatch(/nested too deeply/);
  });

  it("spells out invisible characters in lex errors", () => {
    const result = parseSource(
      puml('Container(a\u200B, "A")\rContainer(b, "B")'),
      FILE,
    );
    const messages = result.parseErrors.map((e) => e.message).join(" ");
    expect(messages).toContain(String.raw`->\u200B<-`);
    expect(messages).toContain(String.raw`->\r<-`);
  });

  it("keeps the preParse text length", () => {
    const src = puml("/' c '/", "skinparam x {", "}", 'Container(a, "A")');
    expect(preParse(src, FILE).text).toHaveLength(src.length);
  });
});
