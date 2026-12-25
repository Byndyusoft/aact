import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { joinPieces } from "../../../src/formats/_shared/includeMap";
import { load } from "../../../src/formats/plantuml/load";
import { parseSource } from "../../../src/formats/plantuml/parser";
import { preprocess } from "../../../src/formats/plantuml/preprocess";
import type { SourceLocation } from "../../../src/model";

/** Every expectation in the tables below is what PlantUML 1.2026.6
 *  prints for the same input with `plantuml -preproc`. */
const HEADER = [
  '!unquoted procedure C($a, $b="", $c="")',
  "EL|$a|$b|$c|",
  "!endprocedure",
  '!$p = "shop"',
  "!$n = 5",
];

const sourceOf = (text: string) => {
  let offset = 0;
  return joinPieces(
    "x.puml",
    text.split(/(?<=\n)/u).map((line, i) => {
      const piece = { text: line, file: "x.puml", offset, line: i + 1 };
      offset += line.length;
      return piece;
    }),
  );
};

const expand = (...lines: string[]): string[] =>
  preprocess(
    sourceOf(["@startuml", ...HEADER, ...lines, "@enduml"].join("\n")),
    "x.puml",
  )
    .source.text.split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("@"));

const inIf = (condition: string): string[] =>
  expand(`!if ${condition}`, "yes", "!else", "no", "!endif");

describe("PlantUML preprocessor — conditions", () => {
  it.each([
    ['("")', "no"],
    ['("0")', "yes"],
    ['($n > 3 && $p == "shop" || %false())', "yes"],
    ['("5" == 5)', "yes"],
    ["($n * 2 + 1 - 4 / 2 == 9)", "yes"],
    ['("10" > 9)', "no"],
    ["(10 >= 9)", "yes"],
    ['("a" < "b")', "yes"],
    ["(3 <= 2)", "no"],
    ['("a" != "a")', "no"],
    ['("a" + 1 == "a1")', "yes"],
    ["$n == 5", "yes"],
    ["(-$n < 0)", "yes"],
    ["(!$n)", "no"],
    ['(%variable_exists("$p"))', "yes"],
    ["(%variable_exists($p))", "no"],
    ['(%function_exists("C"))', "yes"],
    ['(%not($n == 5) || "a" < "b")', "yes"],
  ])("!if %s → %s", (condition, expected) => {
    expect(inIf(condition)).toEqual([expected]);
  });

  it("takes the first !elseif that holds", () => {
    expect(
      expand(
        "!if ($n == 1)",
        "one",
        "!elseif ($n == 5)",
        "five",
        "!elseif (1)",
        "other",
        "!else",
        "none",
        "!endif",
      ),
    ).toEqual(["five"]);
  });

  it("reads !ifdef, !ifndef and !undef", () => {
    expect(
      expand(
        "!ifndef FOO",
        "!define FOO",
        "in",
        "!endif",
        "!ifndef FOO",
        "again",
        "!endif",
        "!undef FOO",
        "!ifdef FOO",
        "defined",
        "!else",
        "undefined",
        "!endif",
      ),
    ).toEqual(["in", "undefined"]);
  });

  it("keeps the first branch, with a note, when the condition is not computable", () => {
    const result = preprocess(
      sourceOf('!if (%getenv("X") == "1")\nyes\n!else\nno\n!endif'),
      "x.puml",
    );
    expect(result.source.text.trim()).toBe("yes");
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].message).toMatch(
      /`%getenv\(\)` is not supported.*its branch is linted/,
    );
  });
});

describe("PlantUML preprocessor — text and variables", () => {
  it.each<[string, string[], string[]]>([
    [
      "expands whole names only",
      ['!$k = "A"', 'x${k} $k_b $k.b $k-b "$k" $kk'],
      ['x${k} $k_b A.b A-b "A" $kk'],
    ],
    [
      "glues with ##",
      ["C($p##_x, svc_$p)", "C(m##_x, a)"],
      ["EL|shop_x|svc_shop||", "EL|m##_x|a||"],
    ],
    [
      "adds numbers and joins strings",
      [
        '!$a = "x" + 1 + 2',
        '!$b = 1 + 2 + "x"',
        "!$c = 10 - 3 - 2",
        "$a $b $c",
      ],
      ["x12 3x 5"],
    ],
    [
      "assigns ?= only when unset",
      ['!$u ?= "first"', '!$u ?= "second"', "u $u"],
      ["u first"],
    ],
    [
      "joins a line ending in a backslash",
      ['!$q = "a" + \\', ' "b"', "t $q"],
      ["t ab"],
    ],
    [
      "does not read variables inside a string expression",
      ['!$q = "$p"', "t $q"],
      ["t $p"],
    ],
    ["leaves unknown variables", ["a $undefined b"], ["a $undefined b"]],
    [
      "replaces a !define as a word",
      ["!define NAME value one", "t NAME NAMED xNAME"],
      ["t value one NAMED xNAME"],
    ],
    ["stops at !exit", ["a", "!exit", "b"], ["a"]],
    [
      "runs the call of an assignment-less directive",
      ['!%set_variable_value("$p", "new")', "t $p"],
      ["t new"],
    ],
  ])("%s", (_, input, expected) => {
    expect(expand(...input)).toEqual(expected);
  });

  it("lets a !define contain its own name", () => {
    expect(expand('!define API C(api, "API")', "API")).toEqual([
      "EL|api|API||",
    ]);
  });

  it("forgets a variable whose new value is not computable", () => {
    expect(expand('!$p = %date("yyyy")', "t $p")).toEqual(["t $p"]);
  });

  it.each([
    ['%strlen("abc")', "3"],
    ['%substr("abcdef", 2, 2)', "cd"],
    ['%substr("abc", 1)', "bc"],
    ['%splitstr("a,,b,", ",")', '["a","b"]'],
    ['%upper("ab")', "AB"],
    ['%lower("AB")', "ab"],
    ['%intval("12")', "12"],
    ["%mod(7,3)", "1"],
    ['%boolval("true")', "1"],
    ['%boolval("false")', "0"],
    ["%not(0)", "1"],
    ["%string(5)", "5"],
    ["%true()", "1"],
    ['%strpos("abc","c")', "2"],
    ["%chr(65)", "A"],
    ['%ord("A")', "65"],
    ["%dec2hex(12)", "c"],
    ['%hex2dec("d")', "13"],
    ['%size("abc")', "3"],
    ["%size([1,2])", "2"],
    ['%size({"a":1})', "1"],
    ['%str2json("[1,2]")', "[1,2]"],
    ['%get_variable_value("$p")', "shop"],
    ["%dollar()%percent()%backslash()", String.raw`$%\ `.trim()],
    ["%newline()", "%newline()"],
    ["%now()", "%now()"],
    ['%str2json("{")', '%str2json("{")'],
    ['%intval("x")', '%intval("x")'],
  ])("%s → %s", (input, expected) => {
    expect(expand(`t ${input}`)).toEqual([`t ${expected}`]);
  });
});

describe("PlantUML preprocessor — JSON", () => {
  it("reads members and items", () => {
    expect(
      expand(
        '!$js = {"list": [{"n": "one"}, {"n": "two"}],',
        ' "o": {"p": "q"}, "e": [], "t": $n}',
        "a $js.list[1].n $js.o.p $js.zz.top $js.t",
        '!$v = $js.o["p"] + "x"',
        "v $v",
      ),
    ).toEqual([expect.stringMatching(/^a two q \{.*\}\.zz\.top 5$/), "v qx"]);
  });

  it("reads fractions and exponents, printed as written", () => {
    expect(
      expand(
        '!$o = {"n": "a", "w": 1.50, "e": 1e3, "m": -0.5, "i": -7}',
        "$o.n $o.w $o.e $o.m $o.i",
        '!foreach $s in [{"n": "x", "cpu": 0.5}, {"n": "y", "cpu": 2}]',
        "$s.n",
        "!endfor",
      ),
    ).toEqual(["a 1.50 1e3 -0.5 -7", "x", "y"]);
  });

  // Only there is `\\"` a quote; a plain string ends at the first one.
  it("reads the escapes of a JSON text", () => {
    expect(
      expand(
        String.raw`!$o = {"n": "say \"hi, there\" now", "u": "\u041f\/q", "b": "C:\\"}`,
        "$o.n $o.u $o.b",
        `!if ($o.n == 'say "hi, there" now')`,
        "same",
        "!endif",
        String.raw`!foreach $s in [{"d": "5\", {wide"}, {"d": "\""}]`,
        "$s.d",
        "!endfor",
        "!$o = {",
        String.raw`"d": "5\", }wide"}`,
        "$o.d",
        String.raw`!$s = "a\"`,
        "$s",
      ),
    ).toEqual([
      String.raw`say "hi, there" now П/q C:\\`,
      "same",
      '5", {wide',
      '"',
      '5", }wide',
      "a\\",
    ]);
  });

  it("reads an absent key as empty", () => {
    expect(
      expand(
        '!$o = {"n": "a", "l": [1]}',
        "x[$o.db]y",
        "!$v = $o.db",
        "[$v]",
        '!if ($o.db != "")',
        "yes",
        "!elseif ($o.db)",
        "yes",
        "!else",
        "no",
        "!endif",
      ),
    ).toEqual(["x[]y", "[]", "no"]);
    expect(expand('!$o = {"l": [1]}', "!$v = $o.l[4]", "$v")).toEqual(["$v"]);
  });

  // What plantuml 1.2026.6 prints.
  it.each([
    ["$o.i + 1", "71"],
    ["1 + $o.i", "17"],
    ["$o.i - 1", "71"],
    ["$o.i * 2", "7*2"],
    ["$o.i / 2", "7/2"],
    ["$o.i + $o.i", "77"],
    ["$o.a[2] + 1", "101"],
    ["$o.b + 1", "true1"],
    ["%intval($o.i) + 1", "8"],
    ["$o.i == 7", "1"],
    ["$o.i > 10", "1"],
    ["$o.a[2] > 9", "0"],
    ["$o.z && 1", "1"],
    ["%mod($o.i, 4)", "0"],
    ['%substr("abc", $o.i)', "abc"],
    ["$o", '{"i":7,"z":0,"b":true,"a":[1,2,10]}'],
    ["$l + 1", "6"],
    ["$l - 1", "4"],
    ["$l < 10", "1"],
    ['$l - "1"', "51"],
    ['"7" * 2', "7*2"],
    ['%size("abc")', "3"],
    ["%size($l)", "0"],
  ])("numbers out of JSON are text: %s → %s", (expression, printed) => {
    const setup = [
      '!$o = {"i": 7, "z": 0, "b": true, "a": [1, 2, 10]}',
      "!$l = 5",
    ];
    expect(expand(...setup, `!$v = ${expression}`, "$v")).toEqual([printed]);
    expect(expand(...setup, `!$n = ${expression}`, "!$v = $n", "$v")).toEqual([
      printed,
    ]);
  });

  it("keeps them text in variables, loops and conditions", () => {
    expect(
      expand(
        '!$o = {"i": 7, "z": 0}',
        "!$n = $o.i",
        "!$n = $n - 1",
        "!$n = $n + 1",
        "$n",
        "!foreach $x in [1, 2]",
        "!$y = $x + 1",
        "$y",
        "!endfor",
        "!if ($o.z)",
        "zero is true",
        "!endif",
        "!if (!$o.i)",
        "so is not",
        "!endif",
      ),
    ).toEqual(["711", "11", "21", "zero is true", "so is not"]);
  });

  it("ends a string at the first quote", () => {
    expect(
      expand(
        String.raw`!$p = "C:\srv\" + "x"`,
        "[$p]",
        "!procedure P($a, $b)",
        "[$a|$b]",
        "!endprocedure",
        String.raw`P("a\", "b\")`,
      ),
    ).toEqual([String.raw`[C:\srv\x]`, String.raw`[a\|b\]`]);
  });

  it("says why a variable has no value", () => {
    const { issues } = preprocess(
      sourceOf("!$l = %get_all_theme()\n!foreach $i in $l\nx\n!endfor\n"),
      "x.puml",
    );
    expect(issues.map((i) => i.message)).toEqual([
      expect.stringContaining(
        "(`$l` has no value: `%get_all_theme()` is not supported)",
      ),
    ]);
  });

  it("iterates lists and object keys", () => {
    expect(
      expand(
        '!foreach $i in [{"n": "one"}, {"n": "two"}]',
        "it $i.n",
        "!endfor",
        '!foreach $k in {"a": 1, "b": 2}',
        "k $k",
        "!endfor",
        "!foreach $x in []",
        "never",
        "!endfor",
      ),
    ).toEqual(["it one", "it two", "k a", "k b"]);
  });
});

describe("PlantUML preprocessor — loops", () => {
  it("runs nested loops", () => {
    expect(
      expand(
        "!$i = 0",
        "!while $i < 2",
        '!foreach $y in ["a", "b"]',
        "$i $y",
        "!endfor",
        "!$i = $i + 1",
        "!endwhile",
      ),
    ).toEqual(["0 a", "0 b", "1 a", "1 b"]);
  });

  it.each([
    ['!foreach $x in %load_json("x.json")', "!endfor"],
    ["!foreach $x in $p", "!endfor"],
    ["!while %now() > 0", "!endwhile"],
  ])("skips the body of `%s` with a note", (open, close) => {
    const result = preprocess(
      sourceOf(`!$p = "a"\n${open}\nC(a)\n${close}\nend`),
      "x.puml",
    );
    expect(result.source.text.trim()).toBe("end");
    expect(result.issues.map((i) => i.message)).toEqual([
      expect.stringMatching(/loop body was not expanded/),
    ]);
  });

  it("gives up on an endless loop and leaves the source alone", () => {
    const text = '!while 1\nx\n!endwhile\nContainer(a, "A")';
    const result = preprocess(sourceOf(text), "x.puml");
    expect(result.source.text).toBe(text);
    expect(result.issues[0].message).toMatch(/does not end/);
  });

  it("gives up on endless recursion", () => {
    const text = "!procedure A()\nA()\n!endprocedure\nA()";
    const result = preprocess(sourceOf(text), "x.puml");
    expect(result.source.text).toBe(text);
    expect(result.issues[0].message).toMatch(/does not end/);
  });

  it("leaves a source with an unclosed block alone", () => {
    for (const text of [
      "!if 1\nx",
      "!procedure A()\nx",
      "!define X(a",
      "!procedure A(\nx",
    ]) {
      expect(preprocess(sourceOf(text), "x.puml").source.text).toBe(text);
    }
  });
});

describe("PlantUML preprocessor — procedures and functions", () => {
  it.each<[string, string[], string[]]>([
    [
      "defaults, keyword arguments and globals",
      [
        '!procedure $svc($name, $kind="svc")',
        "!$loc = $name",
        '!$p = "changed"',
        'C($name, "$name $kind", $p)',
        "!endprocedure",
        '$svc("orders", $kind="K")',
        "after $p [$loc]",
        '$svc($p + "z")',
        "$svc(bare)",
        "$svc(1 + 2)",
      ],
      [
        "EL|orders|orders K|changed|",
        "after changed [$loc]",
        "EL|changedz|changedz svc|changed|",
        "EL|bare|bare svc|changed|",
        "EL|3|3 svc|changed|",
      ],
    ],
    [
      "local and global scope",
      [
        '!global $g = "1"',
        "!procedure P()",
        '!local $p = "l"',
        '!global $g = "2"',
        "q $p",
        "!endprocedure",
        "P()",
        "$g $p",
      ],
      ["q l", "2 shop"],
    ],
    [
      "a callee does not see the caller's locals",
      [
        "!procedure Q($a)",
        '!$inner = "in"',
        "R()",
        "!endprocedure",
        "!procedure R()",
        "r $inner $a",
        "!endprocedure",
        'Q("arg")',
      ],
      ["r $inner $a"],
    ],
    [
      "functions, one-line and with branches",
      [
        '!function $f($x) !return $x + "_f"',
        '!function $g($x, $y="d")',
        '!if ($x == "a")',
        '!return "is-a"',
        "!endif",
        "!return $x + $y",
        "!endfunction",
        't $f("k") $g("a") $g("b") $g("z", $y="q")',
        'C($f("k"), "$p $f(1)")',
      ],
      ["t k_f is-a bd zq", "EL|k_f|shop 1_f||"],
    ],
    [
      "overloads by number of arguments",
      [
        '!function $f($x) !return $x + "1"',
        "!function $f($x, $y) !return $x + $y",
        't $f("a") $f("a", "b")',
      ],
      ["t a1 ab"],
    ],
    [
      "dynamic calls",
      [
        '!function $f($x) !return $x + "_f"',
        "!procedure $svc($name)",
        "S $name",
        "!endprocedure",
        '!$go = "$svc"',
        '%invoke_procedure($go, "dyn")',
        't %call_user_func("$f", "q")',
      ],
      ["S dyn", "t q_f"],
    ],
    [
      "!define with arguments and !definelong",
      [
        "!define M(x, y) C(x, y, z)",
        'M(m1, "Em")',
        "!define Y(a) hello a##_z",
        "Y(1)",
        "!definelong L(x)",
        'C(x, "L x")',
        'C(x##_db, "DB")',
        "!enddefinelong",
        "L(l1)",
      ],
      ["EL|m1|Em|z|", "hello 1_z", "EL|l1|L l1||", "EL|l1_db|DB||"],
    ],
    [
      "text around a call",
      ["!procedure B($a)", "box $a", "!endprocedure", 'B("bb") {', "}"],
      ["box bb {", "}"],
    ],
    [
      "!return ends a procedure",
      ["!procedure P()", "a", "!return", "b", "!endprocedure", "P()"],
      ["a"],
    ],
    [
      "unquoted arguments",
      ["C( sp ace , 'single, q', x(1,2))", 'C(a, say "hi, you" now)'],
      ["EL|sp ace|single, q|x(1,2)|", 'EL|a|say "hi, you" now||'],
    ],
  ])("%s", (_, input, expected) => {
    expect(expand(...input)).toEqual(expected);
  });

  it.each([
    ["too many arguments", 'S("a", "b")'],
    ["a missing argument", "S()"],
    ["an argument that is not computable", "S($nope)"],
  ])("leaves a call with %s and reports the macro", (_, call) => {
    const result = preprocess(
      sourceOf(`!procedure S($a)\nx $a\n!endprocedure\n${call}`),
      "x.puml",
    );
    expect(result.source.text.trim()).toBe(call);
    expect([...result.unexpanded]).toEqual(["S"]);
  });

  it("leaves a function that returns nothing", () => {
    expect(
      expand("!function $f()", "!$z = 1", "!endfunction", "t $f() $z"),
    ).toEqual(["t $f() $z"]);
  });
});

describe("PlantUML load — expanded source", () => {
  let dir = "";
  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-preprocess-"));
  });
  afterAll(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  const loadText = async (text: string) => {
    const file = path.join(dir, "main.puml");
    await fs.writeFile(file, text);
    return load(file);
  };
  const slice = (text: string, at: SourceLocation | undefined): string =>
    at ? text.slice(at.start.offset, at.end.offset) : "";

  const TEXT = String.raw`@startuml
!$team = "Core, Payments"
!$env = "prod"
!procedure $service($id, $name)
  Container($id, "$name", "Go", "Owned by $team")
  ContainerDb($id##_db, "$name DB", "PostgreSQL")
  Rel($id, $id##_db, "Reads, writes")
!endprocedure
System_Boundary(shop, "Shop $env") {
  $service("orders", "Orders")
  !foreach $s in ["stock", "mail"]
  Container($s, "$s", $team)
  Rel(orders, $s, "calls")
  !endfor
}
!if ($env == "dev")
Container(debug, "Debug")
!else
System_Ext(cdn_$env, "CDN \"x\" $env")
Rel(cdn_$env, orders, "x")
!endif
@enduml
`;

  it("declares what macros, loops and branches produce", async () => {
    const { model, issues } = await loadText(TEXT);
    expect(issues).toEqual([]);
    expect(Object.keys(model.elements).toSorted()).toEqual([
      "cdn_prod",
      "mail",
      "orders",
      "orders_db",
      "stock",
    ]);
    expect(model.elements.orders).toMatchObject({
      label: "Orders",
      description: "Owned by Core, Payments",
      technology: "Go",
    });
    expect(model.elements.stock.technology).toBe("Core, Payments");
    expect(model.elements.orders.relations.map((r) => r.to)).toEqual([
      "orders_db",
      "stock",
      "mail",
    ]);
    expect(model.boundaries.shop.label).toBe("Shop prod");
  });

  it("points at the user's text and marks generated constructs", async () => {
    const { model } = await loadText(TEXT);
    const orders = model.elements.orders.sourceLocation;
    expect(slice(TEXT, orders)).toBe('$service("orders", "Orders")');
    expect(orders?.start).toMatchObject({ line: 10, col: 3 });
    expect(orders?.generated).toBe(true);
    const stock = model.elements.stock.sourceLocation;
    expect(slice(TEXT, stock)).toBe('Container($s, "$s", $team)');
    expect(stock?.generated).toBe(true);
    const cdn = model.elements.cdn_prod;
    expect(slice(TEXT, cdn.sourceLocation)).toBe(
      String.raw`System_Ext(cdn_$env, "CDN \"x\" $env")`,
    );
    expect(cdn.sourceLocation?.generated).toBeUndefined();
    expect(slice(TEXT, cdn.relations[0].sourceLocation)).toBe(
      'Rel(cdn_$env, orders, "x")',
    );
    expect(slice(TEXT, model.boundaries.shop.sourceLocation)).toMatch(
      /^System_Boundary\(shop, "Shop \$env"\) \{[\s\S]*\}$/,
    );
  });

  it("reports a parse error at its place in the source", async () => {
    await expect(
      loadText('@startuml\n!$a = "long value"\nContainer($a, "x"\n@enduml\n'),
    ).rejects.toThrow(/Failed to parse PlantUML/);
  });

  it("reads a concatenated argument", async () => {
    const ok = await loadText(
      '@startuml\n!$p = "a"\nContainer($p + "_b", "L" + $p, $tags="x+y")\n@enduml\n',
    );
    expect(ok.model.elements.a_b).toMatchObject({
      label: "La",
      tags: ["x", "y"],
    });
  });

  it.each([
    [String.raw`{"d": "Handles \"new\" orders"}`, 'Handles "new" orders'],
    [String.raw`{"d": "\"q\""}`, '"q"'],
    [String.raw`{"d": "C:\\temp"}`, String.raw`C:\temp`],
  ])("puts a text out of the JSON %s in an argument", async (json, label) => {
    const { model } = await loadText(
      `@startuml\n!$o = ${json}\nContainer(a, $o.d)\nContainer(b, "$o.d")\n@enduml\n`,
    );
    expect(model.elements.a.label).toBe(label);
    expect(model.elements.b.label).toBe(label);
  });

  it("skips a call it cannot expand, with a note", async () => {
    const { model, issues } = await loadText(
      '@startuml\n!procedure S($a)\nContainer($a, "x")\n!endprocedure\nS()\nContainer(b, "B")\n@enduml\n',
    );
    expect(Object.keys(model.elements)).toEqual(["b"]);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      message: expect.stringMatching(/Call to user-defined macro `S`/),
    });
  });

  it("does not run the directives of a second diagram", async () => {
    const { model, issues } = await loadText(
      '@startuml\n!$a = "one"\nContainer($a, "x")\n@enduml\n@startuml\n!procedure P()\n!endprocedure\nContainer(two, "y")\n@enduml\n',
    );
    expect(Object.keys(model.elements)).toEqual(["one"]);
    expect(issues).toHaveLength(1);
  });
});

describe("PlantUML preprocessor — !foreach over what is no list", () => {
  const loop = (value: string) => {
    const { source, issues } = preprocess(
      sourceOf(`!$o = {"n": "x"}\n!foreach $d in ${value}\n$d\n!endfor\n`),
      "x.puml",
    );
    return [source.text.trim(), issues.length];
  };

  it("goes over nothing when the value is empty", () => {
    expect(loop("$o.deps")).toEqual(["", 0]);
    expect(loop('""')).toEqual(["", 0]);
  });

  it("notes any other value", () => {
    expect(loop("$o.n")).toEqual(["", 1]);
    expect(loop("5")).toEqual(["", 1]);
    expect(loop("$unset")).toEqual(["", 1]);
  });
});

describe("PlantUML preprocessor — %splitstr", () => {
  it.each([
    ['"orders, billing;pay", ",; "', "orders billing pay"],
    ['"a::b:c", "::"', "a b c"],
    ['"a,,b", ","', "a b"],
  ])("(%s)", (args, parts) => {
    expect(
      expand(`!foreach $s in %splitstr(${args})`, "$s", "!endfor").join(" "),
    ).toBe(parts);
  });
});

describe("PlantUML preprocessor — %function_exists", () => {
  const C4 = "https://raw.githubusercontent.com/x/C4-PlantUML/master/C4_";
  const exists = (name: string, unread: readonly string[] = [], before = "") =>
    preprocess(
      sourceOf(
        `${before}!if %function_exists("${name}")\nyes\n!else\nno\n!endif\n`,
      ),
      "x.puml",
      unread,
    );

  it.each([
    ["%strlen", [], "yes"],
    ["%nosuch", [], "no"],
    ["%get_json_keys", [], "yes"],
    ["%get_json_type", [], "yes"],
    ["%filename_no_extension", [], "yes"],
    ["%xor", [], "yes"],
    ["Container", [], "no"],
    ["Container", [`${C4}Container.puml`], "yes"],
    ["Container", [`${C4}Context.puml`], "no"],
    ["System", [`${C4}Context.puml`], "yes"],
    ["LAYOUT_WITH_LEGEND", [`${C4}Context.puml`], "yes"],
    ["Container_Boundary", [`${C4}Dynamic.puml`], "yes"],
    ["Component", [`${C4}Container.puml`], "no"],
    ["RelIndex", [`${C4}Dynamic.puml`], "yes"],
    ["Node", [`${C4}Container.puml`], "no"],
    ["Mine", [`${C4}Container.puml`], "no"],
    ["$mine", [`${C4}Container.puml`], "no"],
    ["$mine", ["<C4/C4_Container>", '"$BASE/C4.puml"'], "no"],
    ["$mine", [], "no"],
    ["$getProps", [`${C4}Container.puml`], "yes"],
    ["$getProps", [], "no"],
    ["$getPerson", ["<C4/C4_Context>"], "yes"],
    ["$getPerson", ["<C4/C4>"], "no"],
    ["$getNode_L", [`${C4}Deployment.puml`], "yes"],
    ["$getNode_L", [`${C4}Container.puml`], "no"],
    ["$getParticipant", [`${C4}Dynamic.puml`], "no"],
    ["$getParticipant", [`${C4}Sequence.puml`], "yes"],
    ["Index", [`${C4}Container.puml`], "yes"],
  ])("%s with %j → %s", (name, unread, expected) => {
    const { source, issues } = exists(name, unread);
    expect(source.text.trim()).toBe(expected);
    expect(issues).toEqual([]);
  });

  it("reads the includes left in the text and local copies", () => {
    expect(
      exists("Container", [], "!include <C4/C4_Container>\n").source.text,
    ).toMatch(/yes/);
    expect(
      exists("Container", [], "!procedure Container($a)\n!endprocedure\n")
        .source.text,
    ).toMatch(/yes/);
  });

  it.each([
    "https://example.com/lib/common.puml",
    "<tupadr3/common>",
    "https://example.com/C4-PlantUML/helpers.puml",
    "$BASE/my_C4_Container.puml",
  ])("notes that %s may define a function", (other) => {
    const { source, issues } = exists("$mine", [`${C4}Container.puml`, other]);
    expect(source.text.trim()).toBe("yes");
    expect(issues[0].message).toContain(
      "`$mine` may come from an included library",
    );
  });
});

describe("PlantUML preprocessor — named beside positional arguments", () => {
  it.each([
    ['C($b="Orders", "orders", "Go")', "EL|orders|Orders|Go|"],
    ['C("x", "y", $b="z")', "EL|x|z|y|"],
    ['C("x", $c="1", $c="2")', "EL|x||2|"],
  ])("%s", (call, expected) => {
    expect(expand(call)).toEqual([expected]);
  });

  it("leaves a call with too many arguments alone", () => {
    expect(expand('C("x", "y", "z", $b="w")')).toEqual([
      'C("x", "y", "z", $b="w")',
    ]);
  });
});

describe("PlantUML preprocessor — helpers of the C4 library", () => {
  const helper = (call: string) =>
    expand("!procedure P($a)", call, "!endprocedure", 'P("x")');

  it.each([
    [
      '$getRel("-->>", $a, "b", "l", "", "", "", "", "")',
      'Rel($from="x", $to="b", $label="l")',
    ],
    [
      '$getRel($up("<<..","..>>"), $a, "b", "l", "t", "d", "s", "a+b", "u")',
      'BiRel($from="x", $to="b", $label="l", $techn="t", $descr="d", $sprite="s", $tags="a+b", $link="u")',
    ],
    [
      '$getRel("<<--", $a, "b", "", "", "", "", "", "")',
      'Rel_Back($from="x", $to="b")',
    ],
    [
      '$getElementLine("queue", "external_component", $a, "l", "t", "", "", "", "")',
      'ComponentQueue_Ext($alias="x", $label="l", $techn="t")',
    ],
    [
      '$getElementLine("rectangle", "person", $a, "l", "t", "d", "", "", "")',
      'Person($alias="x", $label="l", $type="t", $descr="d")',
    ],
    [
      '$getElementLine("database", "file_system", $a, "l", "", "", "", "v", "")',
      'SystemDb($alias="x", $label="l", $tags="file_system+v")',
    ],
  ])("reads %s", (call, macro) => {
    expect(helper(call)).toEqual([macro]);
  });

  it("reads a call outside a macro, in a file without directives", () => {
    expect(expand('$getRel("-->>", x, b, "l", "", "", "", "", "")')).toEqual([
      'Rel($from="x", $to="b", $label="l")',
    ]);
  });

  it("keeps a macro of the same name", () => {
    expect(
      expand("!procedure $getRel($a)", "own $a", "!endprocedure", "$getRel(5)"),
    ).toEqual(["own 5"]);
  });

  it("names the calls it leaves out", () => {
    const lines = [
      '$getElementLine("rectangle", "ecosystem", $a, "l (", "", "", "", "", "")',
      '$getRel("-->>", $a, "b")',
      '$getRel("-->>", $a, %getenv("B"), "l", "", "", "", "", "")',
      '$getNode("n", "N")',
    ];
    const text = [
      "@startuml",
      "!procedure P($a)",
      ...lines,
      "!endprocedure",
      'P("x")',
      'Container(c, "C")',
      "@enduml",
    ].join("\n");
    const run = preprocess(sourceOf(text), "x.puml");
    const { model, parseErrors, preParseIssues } = parseSource(
      run.source.text,
      "x.puml",
      run.unexpanded,
    );
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["c"]);
    expect(preParseIssues.map((i) => i.message.split(" was ")[0])).toEqual([
      "Call to C4 library macro `$getElementLine`",
      "Call to C4 library macro `$getRel`",
      "Call to C4 library macro `$getRel`",
      "Call to C4 library macro `$getNode`",
    ]);
  });
});

describe("PlantUML preprocessor — macros named like C4 relations", () => {
  it.each([
    [
      "Rel_Async",
      "!unquoted procedure Rel_Async($f, $t, $l)",
      "Rel($f, $t, $l)",
      "!endprocedure",
    ],
    [
      "BiRel_Mine",
      "!procedure BiRel_Mine($f, $t, $l)",
      "Rel($f, $t, $l)",
      "!endprocedure",
    ],
    ["Rel_Kafka", "!define Rel_Kafka(f, t, l) Rel(f, t, l)"],
    ["Lay_Mine", "!define Lay_Mine(f, t, l) Rel(f, t, l)"],
  ])("runs %s", (name, ...definition) => {
    expect(expand(...definition, `${name}(a, b, "x")`)).toEqual([
      expect.stringMatching(/^Rel\(a, b, "?x"?\)$/),
    ]);
  });

  it("keeps the calls of the library's own macros", () => {
    expect(
      expand(
        "!unquoted procedure Rel_Back_L($f, $t, $l)",
        "Rel($f, $t, $l)",
        "!endprocedure",
        'Rel_Back_L(a, b, "x")',
      ),
    ).toEqual(['Rel_Back_L(a, b, "x")']);
  });
});
