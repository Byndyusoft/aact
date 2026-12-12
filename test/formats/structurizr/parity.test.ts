import { load } from "../../../src/formats/structurizr/load";
import type { LoadResult } from "../../../src/formats/types";

/**
 * The same architecture loaded from Structurizr DSL and from its
 * structurizr-cli JSON export must give the same Model. `workspace.json`
 * next to the DSL was produced by
 * `structurizr-cli export -workspace workspace.dsl -format json`; re-run
 * that after editing the DSL.
 */
const FIXTURE = "test/formats/structurizr/fixtures/parity";

const withoutLocations = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value, (key, v: unknown) =>
      key === "sourceLocation" ? undefined : v,
    ),
  );

const issueSet = (result: LoadResult): string[] =>
  result.issues.map((i) => JSON.stringify(i)).toSorted();

describe("structurizr — DSL and workspace.json parity", () => {
  let dsl: LoadResult;
  let json: LoadResult;
  beforeAll(async () => {
    dsl = await load(`${FIXTURE}/workspace.dsl`);
    json = await load(`${FIXTURE}/workspace.json`);
  });

  it("loads the same Model from both sources", () => {
    expect(withoutLocations(json.model)).toEqual(withoutLocations(dsl.model));
  });

  it("reports the same issues, with the same codes", () => {
    expect(issueSet(json)).toEqual(issueSet(dsl));
    expect(
      dsl.issues
        .map((i) => (i.kind === "loader-warning" ? i.code : i.kind))
        .toSorted(),
    ).toEqual([
      "relationship-destination-not-represented",
      "relationship-source-not-represented",
    ]);
  });

  it("covers the cases the two loaders used to disagree on", () => {
    const e = dsl.model.elements;
    // External tag on a person and a container; inherited inside an
    // external system that has containers.
    expect(e.partner.external).toBe(true);
    expect(e.legacy.external).toBe(true);
    expect(e.crmApi.external).toBe(true);
    expect(dsl.model.boundaries.crm).toBeDefined();
    // Component kinds inferred from tags and technology.
    expect(e.invoiceStore.kind).toBe("ComponentDb");
    expect(e.invoiceQueue.kind).toBe("ComponentQueue");
    // Group only on direct members.
    expect(dsl.model.boundaries.shop.properties?.group).toBe("Acme");
    expect(e.ordersApi.properties?.group).toBeUndefined();
    expect(e.web.properties?.group).toBe("Front/Inner");
    // Perspectives, custom element, workspace metadata.
    expect(e.ordersApi.properties?.["perspective.Ops.value"]).toBe("");
    expect(e.sensor.kind).toBe("Container");
    expect(json.model.workspace?.name).toBe("Parity");
  });
});
