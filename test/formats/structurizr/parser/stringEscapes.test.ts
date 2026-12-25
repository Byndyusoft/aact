import { describe, expect, it } from "vitest";

import { parseSource } from "../../../../src/formats/structurizr/parser";

const labelOf = (quoted: string): string | undefined => {
  const result = parseSource(
    `workspace {\n  model {\n    a = softwareSystem ${quoted}\n  }\n}\n`,
    "w.dsl",
  );
  expect(result.parseErrors).toEqual([]);
  return result.model.elements.a?.label;
};

describe("Structurizr DSL — string escapes", () => {
  it("keeps a lone backslash, as the reference does", () => {
    expect(labelOf(String.raw`"a \ b"`)).toBe(String.raw`a \ b`);
    expect(labelOf(String.raw`"C:\temp\x"`)).toBe(String.raw`C:\temp\x`);
  });

  it("unescapes an escaped quote and newline like the reference", () => {
    expect(labelOf(String.raw`"say \"hi\"\nbye"`)).toBe('say "hi"\nbye');
  });

  it('keeps `\\\\` and `\\r`: only `\\"` and `\\n` are escapes', () => {
    expect(labelOf(String.raw`"\\host\repo"`)).toBe(String.raw`\\host\repo`);
    expect(labelOf(String.raw`"a\\nb"`)).toBe("a\\\nb");
  });

  it("reads `\\n` in an unquoted word the same", () => {
    expect(labelOf(String.raw`C:\new\data`)).toBe("C:\new\\data");
  });

  it("goes on after a quote with any backslash in front", () => {
    expect(labelOf(String.raw`"a\\"b"`)).toBe(String.raw`a\"b`);
    expect(labelOf(String.raw`"end\\"`)).toBe(String.raw`end\"`);
  });
});
