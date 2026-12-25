import {
  parseDotenv,
  parseRawDotenv,
} from "../../../src/formats/_shared/dotenv";
import { interpolate } from "../../../src/formats/_shared/interpolate";

const parse = (text: string, project: Record<string, string> = {}) => {
  const values = new Map<string, string>();
  const malformed = parseDotenv(text, values, (name) => project[name]);
  return { values: Object.fromEntries(values), malformed };
};

describe("parseDotenv", () => {
  it.each([
    ["A=1", "1"],
    ["export A=1", "1"],
    ["A: 1", "1"],
    ["  A = 1  ", "1"],
    ["A=1 # note", "1"],
    ["A=x#y", "x#y"],
    ["A='$B # x'", "$B # x"],
    [String.raw`A='it\'s'`, "it's"],
    [String.raw`A="a\n\"b\" \q"`, 'a\n"b" \\q'],
    ['A="one\ntwo"', "one\ntwo"],
    ["A=", ""],
    ["A='open", "'open"],
    ["\uFEFFA=1\r\n", "1"],
  ])("reads %j", (text, value) => {
    expect(parse(text)).toEqual({ values: { A: value }, malformed: [] });
  });

  it("expands variables, the project's before the file's own", () => {
    expect(
      parse('H=own\nA=$H:${P}\nB="${NONE:-d}|${NONE}|${H+set}"', { P: "p" })
        .values,
    ).toEqual({ H: "own", A: "own:p", B: "d||set" });
    expect(parse("H=own\nA=$H", { H: "project" }).values.A).toBe("project");
  });

  it("takes a bare name from the project", () => {
    expect(parse("A\nB\n", { A: "1" }).values).toEqual({ A: "1" });
  });

  it("numbers malformed lines past multi-line values", () => {
    expect(parse('A="1\n2"\n\n# c\n?bad\nB=2\nnot an assignment')).toEqual({
      values: { A: "1\n2", B: "2" },
      malformed: [5, 7],
    });
  });

  it("turns $$ into $, except in single quotes", () => {
    expect(
      parse(
        ["A=$$5", "B='$$5'", String.raw`C="\$x"`, "D=${NO:-d$$e}"].join("\n"),
      ).values,
    ).toEqual({ A: "$5", B: "$$5", C: "$x", D: "d$e" });
  });

  it("keeps raw files verbatim", () => {
    const values = new Map<string, string>();
    expect(parseRawDotenv('# c\nA="$B" # x\n\nbroken\n', values)).toEqual([4]);
    expect(Object.fromEntries(values)).toEqual({ A: '"$B" # x' });
  });
});

describe("interpolate", () => {
  const known: Record<string, string> = { A: "a", EMPTY: "", D: "${A}" };
  const put = (text: string) => interpolate(text, (name) => known[name]);

  it.each([
    ["$A-${A}", "a-a"],
    ["$$A-$${A}-$$$A", "$A-${A}-$a"],
    ["${EMPTY:-x}${EMPTY-y}", "x"],
    ["${A:+yes}${EMPTY:+no}${EMPTY+set}", "yesset"],
    ["${A:?required}", "a"],
    ["${EMPTY:-${A}}", "a"],
    // A value is not expanded again.
    ["$D", "${A}"],
    // Unset: the default, or the reference as written.
    ["$X-${X}-${X:-${A}}-${X:?needed}", "$X-${X}-a-${X}"],
    ["${X:-$$x}${X:-5$}", "$x5$"],
    ['${X:-{"a":1}}', '{"a":1}'],
    // Braces in the default: it ends where Docker ends it.
    ['${A:-{"a":1}} ${X:+{"a":1}}', "a "],
    ["${X:-{}", "{"],
    ["${A:-{}", "a"],
    ["${X:-{{b}}}${X:-${A:+{b}}}", "{{b}}{b}"],
    ["${A:-{ {b} }}${X:-}}", "a}"],
    // Never closed, or closed on another line.
    ["${X:-$A", "${X:-a"],
    ["${X:-\n}", "${X:-\n}"],
    // Not references.
    ["$5 100$ $-", "$5 100$ $-"],
  ])("%s → %s", (text, expected) => {
    expect(put(text)).toBe(expected);
  });

  it("resolves a default that is an unknown variable", () => {
    expect(interpolate("${A-${B}}:1")).toBe("${B}:1");
  });
});
