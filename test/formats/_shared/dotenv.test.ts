import {
  parseDotenv,
  parseRawDotenv,
} from "../../../src/formats/_shared/dotenv";
import {
  interpolate,
  substitute,
} from "../../../src/formats/_shared/interpolate";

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

  it("keeps raw files verbatim", () => {
    const values = new Map<string, string>();
    expect(parseRawDotenv('# c\nA="$B" # x\n\nbroken\n', values)).toEqual([4]);
    expect(Object.fromEntries(values)).toEqual({ A: '"$B" # x' });
  });
});

describe("substitute", () => {
  const known: Record<string, string> = { A: "a", EMPTY: "", D: "${A}" };
  const put = (text: string) => substitute(text, (name) => known[name]);

  it.each([
    ["$A-${A}", "a-a"],
    ["$$A", "$$A"],
    ["${EMPTY:-x}${EMPTY-y}", "x"],
    ["${A:+yes}${EMPTY:+no}${EMPTY+set}", "yesset"],
    ["${A:?required}", "a"],
    ["${EMPTY:-${A}}", "a"],
    // A value is not expanded again.
    ["$D", "${A}"],
    // Unknown references stay for `interpolate`.
    ["$X-${X:-${A}}", "${X}-${X:-a}"],
  ])("%s → %s", (text, expected) => {
    expect(put(text)).toBe(expected);
  });

  it("resolves a default that is an unknown variable", () => {
    expect(interpolate("${A-${B}}:1")).toBe("${B}:1");
  });
});
