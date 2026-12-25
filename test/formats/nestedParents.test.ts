import type { DiffOptions, DiffSide } from "../../src/diff";
import { computeDiff } from "../../src/diff";
import { generate as composeGenerate } from "../../src/formats/compose/generate";
import { generate as kubernetesGenerate } from "../../src/formats/kubernetes/generate";
import { validateModelInput } from "../../src/formats/model-json/schema";
import { generate as plantumlGenerate } from "../../src/formats/plantuml/generate";
import { generate as structurizrGenerate } from "../../src/formats/structurizr/generate";
import { parseSource } from "../../src/formats/structurizr/parser";
import type { Model } from "../../src/model";
import { allRelations, buildModel } from "../../src/model";
import { loadPumlString } from "../helpers/loadPumlString";

// Relations written on a parent, through every loader and generator.

const DSL = `workspace {
  model {
    user = person "User"
    crm = softwareSystem "CRM" { crmApi = container "CRM API" }
    shop = softwareSystem "Shop" {
      api = container "API" { ctl = component "Controller" }
      db = container "DB" "" "PostgreSQL"
    }
    user -> shop "Buys"
    shop -> crm "Syncs" "REST" "async"
    shop -> crmApi "Syncs"
    api -> db "Reads"
    ctl -> db "Reads"
  }
}`;
const model = parseSource(DSL, "w.dsl").model;

const SIDE = {} as DiffSide;

const edges = (m: Model): string[] =>
  allRelations(m)
    .map((r) => `${r.from.name} -> ${r.relation.to}`)
    .toSorted();
const EDGES = [
  "api -> db",
  "ctl -> db",
  "shop -> crm",
  "shop -> crmApi",
  "user -> shop",
];

describe("relations of a parent — formats", () => {
  it("Structurizr DSL round-trips them, outermost first", () => {
    const { content } = structurizrGenerate(model).files[0];
    const again = parseSource(content, "out.dsl");
    expect(again.parseErrors).toEqual([]);
    expect(edges(again.model)).toEqual(EDGES);
    // Structurizr implies `shop -> crm` from `shop -> crmApi`; the
    // explicit one has to come first or it is rejected as a duplicate.
    expect(content.indexOf("shop -> crm ")).toBeLessThan(
      content.indexOf("shop -> crmApi "),
    );
    expect(structurizrGenerate(model).issues).toBeUndefined();
  });

  it("PlantUML round-trips them", async () => {
    const { content } = plantumlGenerate(model).files[0];
    expect(content).toContain('Rel(shop, crm, "Syncs", "REST", $tags="async")');
    const again = await loadPumlString(content);
    expect(edges(again.model)).toEqual(EDGES);
  });

  it("PlantUML reads properties of a relation from a boundary", async () => {
    const { model: loaded } = await loadPumlString(`@startuml
System_Boundary(shop, "Shop") {
  Container(api, "API")
}
System(crm, "CRM")
AddProperty("sla", "99")
Rel(shop, crm, "Syncs")
@enduml`);
    expect(loaded.boundaries.shop.relations).toEqual([
      expect.objectContaining({ to: "crm", properties: { sla: "99" } }),
    ]);
  });

  it("model-json keeps them", () => {
    const raw = structuredClone(model) as unknown as Record<string, unknown>;
    const again = buildModel(validateModelInput(raw, "m.json", ""));
    expect(edges(again.model)).toEqual(EDGES);
  });

  it("Kubernetes gives them to the workload the container becomes", () => {
    const files = kubernetesGenerate(
      parseSource(DSL.replace('    ctl -> db "Reads"\n', ""), "w.dsl").model,
    );
    const api = files.files.find((f) => f.content.includes("name: api\n"));
    expect(api?.content).toContain("DB");
    expect(
      files.issues?.find((i) => i.code === "relations-dropped")?.subjects,
    ).toEqual(expect.arrayContaining(["shop -> crm", "user -> shop"]));
  });

  it("Compose reports the ones it cannot write", () => {
    const dropped = composeGenerate(model).issues?.find((i) =>
      i.subjects?.includes("shop -> crm"),
    );
    expect(dropped).toBeDefined();
  });
});

const diff = (before: Model, after: Model, options?: DiffOptions) =>
  computeDiff(before, after, SIDE, SIDE, options);

describe("relations of a parent — diff", () => {
  const without = parseSource(
    DSL.replace(/ {4}shop -> crm "Syncs".*\n/, ""),
    "w.dsl",
  ).model;

  it("sees one added and one changed", () => {
    const added = diff(without, model).changes;
    expect(added).toEqual([
      expect.objectContaining({
        entity: "relation",
        action: "added",
        from: "shop",
        to: "crm",
      }),
    ]);
    const renamed = parseSource(DSL.replace('"Buys"', '"Orders"'), "w.dsl");
    expect(diff(model, renamed.model).changes).toEqual([
      expect.objectContaining({ entity: "relation", from: "user", to: "shop" }),
    ]);
  });

  it("stays silent about a leaf that gets its first component", () => {
    const leaf = parseSource(
      DSL.replace('{ ctl = component "Controller" }', "").replace(
        '    ctl -> db "Reads"\n',
        "",
      ),
      "w.dsl",
    ).model;
    const relations = diff(leaf, model).changes.filter(
      (c) => c.entity === "relation",
    );
    expect(relations.map((c) => c.address)).toEqual([
      expect.stringContaining("ctl"),
    ]);
  });

  it("follows a renamed system into its relations", () => {
    const renamed = parseSource(
      DSL.replaceAll(/\bshop\b/g, "store"),
      "w.dsl",
    ).model;
    const { changes } = diff(model, renamed);
    expect(changes.filter((c) => c.entity === "relation")).toEqual([]);
    expect(changes).toContainEqual(
      expect.objectContaining({ entity: "boundary", action: "renamed" }),
    );
  });

  it("follows a rename that changes every name inside the system", () => {
    const hierarchical = (name: string) =>
      parseSource(
        `workspace {
  !identifiers hierarchical
  model {
    ${name} = softwareSystem "Shop" {
      api = container "API" {
        ctl = component "Controller"
      }
    }
    crm = softwareSystem "CRM"
    crm -> ${name}.api
    ${name}.api -> crm
  }
}`,
        "w.dsl",
      ).model;
    const { changes } = diff(hierarchical("shop"), hierarchical("store"));
    expect(changes.filter((c) => c.action !== "renamed")).toEqual([]);
    expect(
      changes.map((c) => ("name" in c ? c.name : c.entity)).toSorted(),
    ).toEqual(["store", "store.api", "store.api.ctl"]);
  });

  it("leaves locations out of the patch", () => {
    const { patch } = diff(without, model, { withPatch: true });
    expect(patch?.length).toBeGreaterThan(0);
    expect(JSON.stringify(patch)).not.toContain("sourceLocation");
  });
});
