import {
  MAX_NESTING_DEPTH,
  parseSource,
} from "../../../../src/formats/structurizr/parser";
import { timeBudget } from "../../../helpers/timeBudget";

const parse = (src: string) => parseSource(src, "test.dsl");

const nestedGroups = (depth: number): string =>
  `workspace {\nmodel {\n${'group "g" {\n'.repeat(depth - 2)}a = softwareSystem "A"\n${"}\n".repeat(depth)}`;

describe("Structurizr parser — robustness", () => {
  it("reports an unterminated block comment once, at its opening", () => {
    const src = `workspace {\nmodel {\na = softwareSystem "A"\n${"/* x\n".repeat(50)}}\n}\n`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([
      {
        message: expect.stringContaining("Unterminated block comment"),
        line: 4,
        column: 1,
      },
    ]);
  });

  it("reports an unterminated text block", () => {
    const src = `workspace {\nmodel {\na = softwareSystem "A" """never closed\n}\n}\n`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("Unterminated text block"),
        line: 3,
      }),
    ]);
  });

  it("lexes many unclosed comment openers in linear time", () => {
    const src = `workspace {\nmodel {\n${"/* x\n".repeat(40_000)}}\n}\n`;
    const started = performance.now();
    parse(src);
    // Quadratic re-scanning took seconds on this input.
    expect(performance.now() - started).toBeLessThan(timeBudget(2000));
  });

  it("still parses closed block comments", () => {
    const { parseErrors, model } = parse(
      `workspace {\n/* a\n b */\nmodel { /* c */\na = softwareSystem "A"\n}\n}\n`,
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toBeDefined();
  });

  it(`accepts nesting up to ${MAX_NESTING_DEPTH} levels`, () => {
    const { parseErrors, model } = parse(nestedGroups(MAX_NESTING_DEPTH));
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toBeDefined();
  });

  it("reports nesting that is too deep instead of overflowing the stack", () => {
    const { parseErrors, model } = parse(nestedGroups(5000));
    expect(parseErrors).toEqual([
      {
        message: expect.stringContaining(
          `nested more than ${MAX_NESTING_DEPTH} levels deep`,
        ),
        line: MAX_NESTING_DEPTH + 1,
        column: 11,
      },
    ]);
    expect(model.elements).toEqual({});
  });

  it("loads relationships in large workspaces without quadratic lookups", () => {
    const n = 5000;
    const lines = [`workspace {`, `model {`, `s = softwareSystem "S" {`];
    for (let i = 0; i < n; i++) lines.push(`e${i} = container "E${i}"`);
    for (let i = 0; i < 5 * n; i++) {
      lines.push(`e${i % n} -> e${(i * 7 + 1) % n} "r${i}"`);
    }
    lines.push("}", "}", "}");
    const started = performance.now();
    const { parseErrors, model } = parse(lines.join("\n"));
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toHaveLength(n);
    expect(performance.now() - started).toBeLessThan(timeBudget(5000));
  });
});
