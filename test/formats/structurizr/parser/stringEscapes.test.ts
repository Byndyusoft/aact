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

  it("unescapes a doubled backslash and CR, which aact's writer emits", () => {
    expect(labelOf(String.raw`"a\\b\rc"`)).toBe("a\\b\rc");
  });
});
