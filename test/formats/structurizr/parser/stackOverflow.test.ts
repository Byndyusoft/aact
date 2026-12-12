import { parseSource } from "../../../../src/formats/structurizr/parser";

vi.mock("../../../../src/formats/structurizr/parser/visitor", () => ({
  buildAst: () => {
    throw new RangeError("Maximum call stack size exceeded");
  },
}));

describe("Structurizr parser — stack overflow backstop", () => {
  it("turns a stack overflow into a parse error", () => {
    const { parseErrors } = parseSource("workspace {\n}\n", "t.dsl");
    expect(parseErrors).toEqual([
      { message: expect.stringContaining("nested too deeply") },
    ]);
  });
});
