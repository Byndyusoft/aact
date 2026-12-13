// In an application, import these from "aact".
import type { Model } from "../../src";
import { canLoad, plantumlFormat } from "../../src";

function checkRepositoryAccess(model: Model) {
  const violations: string[] = [];
  for (const source of Object.values(model.elements)) {
    for (const relation of source.relations) {
      const target = model.elements[relation.to];
      if (!target?.tags.includes("repo")) continue;

      const readOnly = relation.tags.includes("ro");
      const canWrite = relation.tags.includes("rw");
      const edge = `${source.name} -> ${target.name}`;
      if (readOnly === canWrite) {
        violations.push(`${edge}: expected exactly one of ro or rw`);
      } else if (canWrite && !source.tags.includes("orchestrator")) {
        violations.push(`${edge}: write bypasses the orchestrator`);
      }
    }
  }
  return violations;
}

it("allows direct reads and orchestrated writes, flags bypasses and ambiguous access", async () => {
  if (!canLoad(plantumlFormat)) throw new Error("Missing PlantUML loader");
  const { model } = await plantumlFormat.load(
    "examples/orchestrator-plantuml/architecture.puml",
  );

  // Check that the two permitted edges actually made it into the model.
  expect(model.elements.storefront.relations).toMatchObject([
    { to: "orders_repo", tags: ["ro"] },
  ]);
  expect(model.elements.checkout.relations).toMatchObject([
    { to: "orders_repo", tags: ["rw"] },
  ]);

  // The teaching diagram deliberately contains three errors. With a clean
  // project diagram use expect(checkRepositoryAccess(model)).toEqual([]).
  expect(checkRepositoryAccess(model).toSorted()).toEqual([
    "importer -> orders_repo: expected exactly one of ro or rw",
    "legacy -> orders_repo: expected exactly one of ro or rw",
    "support -> orders_repo: write bypasses the orchestrator",
  ]);
});
