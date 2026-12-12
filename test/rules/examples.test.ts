import { ruleRegistry } from "../../src/rules/registry";
import { loadPumlString } from "../helpers/loadPumlString";

// Every documented example is a promise to users (`aact rule explain`,
// docs/reference): a `bad` snippet must trip its rule, a `good` one must
// pass. Examples are C4-PlantUML snippets, so they go through the real
// PlantUML loader with the default (no-options) rule configuration.
const cases = ruleRegistry.flatMap((rule) =>
  (rule.examples ?? []).map((example) => ({
    rule,
    example,
    title: `${rule.name} — ${example.label}`,
  })),
);

describe("rule examples", () => {
  it("every registered rule ships a good and a bad example", () => {
    for (const rule of ruleRegistry) {
      const labels = (rule.examples ?? []).map((e) => e.label).sort();
      expect(labels, rule.name).toEqual(["bad", "good"]);
    }
  });

  it.each(cases)("$title", async ({ rule, example }) => {
    const { model } = await loadPumlString(
      `@startuml\n!include <C4/C4_Container>\n${example.source}\n@enduml\n`,
    );
    // Guard against a snippet that silently fails to parse — an empty
    // model would make every `good` example pass for the wrong reason.
    expect(Object.keys(model.elements).length).toBeGreaterThan(1);
    const violations = rule.check(model);
    if (example.label === "bad") {
      expect(violations.length).toBeGreaterThan(0);
    } else {
      expect(violations).toEqual([]);
    }
  });
});
