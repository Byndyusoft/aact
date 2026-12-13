import type { AactConfig, Model, RuleDefinition } from "../../src";
import { makeModel } from "../helpers/makeModel";

vi.mock("aact", async () => await import("../../src/index"));

const { runChecks } = await import("../../packages/view/src/check");
const { errorLocation } = await import("../../packages/view/src/errors");

const config = (
  rules: AactConfig["rules"],
  customRules: RuleDefinition[] = [],
) =>
  ({
    source: { type: "plantuml", path: "a.puml" },
    rules,
    customRules,
  }) as unknown as AactConfig;

const custom = (
  name: string,
  check: RuleDefinition["check"],
): RuleDefinition => ({
  name,
  description: name,
  check,
});

describe("aact view — rules on the canvas", () => {
  const model: Model = makeModel({ elements: [] });

  it("runs only the rules the config enables, like aact check", () => {
    const flagged = custom("everything", () => [
      { target: "x", targetKind: "element", message: "bad" },
    ]);
    const off = custom("off", () => {
      throw new Error("must not run");
    });
    const out = runChecks(
      model,
      config({ acyclic: true, off: false }, [flagged, off]),
    );
    expect(out.rules).toEqual(["acyclic", "everything"]);
    expect(out.violations).toEqual([
      {
        ruleId: "everything",
        target: "x",
        targetKind: "element",
        message: "bad",
      },
    ]);
    expect(out.failures).toEqual([]);
  });

  it("reports a throwing rule instead of failing the reload", () => {
    const broken = custom("broken", () => {
      throw new Error("boom");
    });
    const notError = custom("odd", () => {
      // Custom rules are user code and may throw anything; this covers a
      // non-Error throw on purpose.
      // eslint-disable-next-line @typescript-eslint/only-throw-error
      throw "plain";
    });
    const clash = custom("acyclic", () => [
      { target: "y", targetKind: "element", message: "shadowed" },
    ]);
    const out = runChecks(model, config(undefined, [broken, notError, clash]));
    expect(out.rules).toEqual(["broken", "odd"]);
    expect(out.failures).toEqual([
      { ruleId: "broken", message: "boom" },
      { ruleId: "odd", message: "plain" },
    ]);
  });

  it("passes rule options through", () => {
    const seen: unknown[] = [];
    const rule = custom("opts", (_m, o) => {
      seen.push(o);
      return [];
    });
    runChecks(model, config({ opts: { level: 2 } }, [rule]));
    runChecks(model, config({ opts: true }, [rule]));
    expect(seen).toEqual([{ level: 2 }, undefined]);
  });
});

describe("aact view — where a reload failed", () => {
  it("prefers the position the parser attached", () => {
    const error = Object.assign(new Error("x"), {
      file: "/w/a.dsl",
      line: 4,
      column: 7,
    });
    expect(errorLocation(error, "/w/main.dsl")).toEqual({
      file: "/w/a.dsl",
      line: 4,
      column: 7,
    });
    const lineOnly = Object.assign(new Error("x"), { line: 9 });
    expect(errorLocation(lineOnly, "/w/main.dsl")).toEqual({
      file: "/w/main.dsl",
      line: 9,
      column: 1,
    });
  });

  it("falls back to a leading line:column in the message", () => {
    expect(
      errorLocation(new Error("Failed:\n  40:23 Expecting one of"), "/w/a.dsl"),
    ).toEqual({
      file: "/w/a.dsl",
      line: 40,
      column: 23,
    });
    expect(errorLocation("no position here", "/w/a.dsl")).toBeUndefined();
    expect(errorLocation(new Error("1:2 x"), null)).toBeUndefined();
  });
});
