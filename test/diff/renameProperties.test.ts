import { fc, test as propTest } from "@fast-check/vitest";

import { computeDiff } from "../../src/diff";
import {
  boundarySimilarity,
  elementSimilarity,
  identifierSimilarity,
  MIN_IDENTITY_SIMILARITY,
} from "../../src/diff/similarity";
import type { ElementKind, Model } from "../../src/model";
import type { ElementSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const SIDE_BASE = { source: "baseline", format: "model-json" } as const;
const SIDE_CURR = { source: "current", format: "model-json" } as const;

const diff = (a: Model, b: Model, renameThreshold?: number) =>
  computeDiff(a, b, SIDE_BASE, SIDE_CURR, { renameThreshold });

const renames = (a: Model, b: Model, renameThreshold?: number) =>
  diff(a, b, renameThreshold).changes.filter(
    (c) => c.entity === "element" && c.action === "renamed",
  );

// Two disjoint alphabets: identifiers drawn from different ones share no
// character, so no edit-distance or containment signal links them.
const identFrom = (alphabet: string) =>
  fc
    .array(fc.constantFrom(...alphabet), { minLength: 2, maxLength: 10 })
    .map((cs) => cs.join(""));
const leftIdent = identFrom("abcdefghij");
const rightIdent = identFrom("klmnopqrsu");

const kindArb = fc.constantFrom<ElementKind>(
  "Container",
  "ContainerDb",
  "Component",
  "System",
  "Person",
);
const optionalText = fc.option(fc.constantFrom("Java", "Go", "Postgres"), {
  nil: undefined,
});
const tagsArb = fc.subarray(["backend", "pci", "legacy"]);

describe("rename pairing — properties", () => {
  propTest.prop([
    leftIdent,
    leftIdent,
    rightIdent,
    rightIdent,
    kindArb,
    optionalText,
    fc.option(fc.constantFrom("Handles things", "Stores stuff"), {
      nil: undefined,
    }),
    tagsArb,
    fc.boolean(),
  ])(
    "unrelated names and labels never pair, whatever else they share",
    (oldName, oldLabel, newName, newLabel, kind, tech, desc, tags, rel) => {
      const shared = {
        kind,
        technology: tech,
        description: desc,
        tags,
        relations: rel ? [{ to: "hub" }] : [],
      };
      const a = makeModel({
        elements: [
          { name: "hub", label: "Hub" },
          { name: oldName, label: oldLabel, ...shared },
        ],
      });
      const b = makeModel({
        elements: [
          { name: "hub", label: "Hub" },
          { name: newName, label: newLabel, ...shared },
        ],
      });
      expect(renames(a, b)).toEqual([]);
      // Even the loosest threshold refuses a zero-similarity pair.
      expect(renames(a, b, 0)).toEqual([]);
    },
  );

  propTest.prop([
    leftIdent,
    rightIdent,
    fc.constantFrom("Orders", "Billing Service", "Search"),
    kindArb,
    optionalText,
    fc.option(fc.constantFrom("Handles things", "Stores stuff"), {
      nil: undefined,
    }),
    tagsArb,
    fc.boolean(),
  ])(
    "a true rename (same everything, new id) still pairs",
    (oldName, newName, label, kind, tech, desc, tags, rel) => {
      const shared: Omit<ElementSpec, "name"> = {
        label,
        kind,
        technology: tech,
        description: desc,
        tags,
        relations: rel ? [{ to: "hub" }] : [],
      };
      const a = makeModel({
        elements: [
          { name: "hub", label: "Hub" },
          { name: oldName, ...shared },
        ],
      });
      const b = makeModel({
        elements: [
          { name: "hub", label: "Hub" },
          { name: newName, ...shared },
        ],
      });
      const found = renames(a, b);
      expect(found).toHaveLength(1);
      expect(found[0]).toMatchObject({ name: newName, previousName: oldName });
    },
  );
});

describe("rename pairing — regressions", () => {
  it("does not pair unrelated same-technology containers (Billing ≠ Search)", () => {
    const a = makeModel({
      elements: [
        { name: "api", label: "API", technology: "Go", relations: [] },
        { name: "billing", label: "Billing Service", technology: "Java" },
      ],
    });
    const b = makeModel({
      elements: [
        { name: "api", label: "API", technology: "Go" },
        { name: "search", label: "Full-text Search", technology: "Java" },
      ],
    });
    expect(renames(a, b)).toEqual([]);
  });

  it("threshold 0 never pairs across kinds (Person ↔ ContainerDb)", () => {
    const a = makeModel({
      elements: [{ name: "u", label: "User", kind: "Person" }],
    });
    const b = makeModel({
      elements: [
        {
          name: "db",
          label: "Orders DB",
          kind: "ContainerDb",
          technology: "Postgres",
        },
      ],
    });
    expect(renames(a, b, 0)).toEqual([]);
  });

  it("threshold 0 never pairs boundaries of different kinds", () => {
    const a = makeModel({
      boundaries: [{ name: "x", label: "Same", kind: "System" }],
    });
    const b = makeModel({
      boundaries: [{ name: "y", label: "Same", kind: "Container" }],
    });
    expect(diff(a, b, 0).changes.filter((c) => c.action === "renamed")).toEqual(
      [],
    );
  });

  it("orders changes by code unit, not locale (uppercase before lowercase)", () => {
    const a = makeModel({ elements: [] });
    const b = makeModel({
      elements: [
        { name: "b", label: "Zulu" },
        { name: "B", label: "Yankee" },
        { name: "a", label: "Xray" },
      ],
    });
    const addresses = diff(a, b).changes.map((c) => c.address);
    expect(addresses).toEqual(["element:B", "element:a", "element:b"]);
  });
});

describe("similarity — absent evidence and identity floor", () => {
  it("empty-on-both fields carry no weight", () => {
    const els = makeModel({
      elements: [
        { name: "a", label: "Same" },
        { name: "b", label: "Same" },
      ],
    }).elements;
    // Only identity (label match), label and external are evidence: all
    // three agree, so the score is a full 1 rather than being diluted
    // or inflated by empty technology / tags / relations / description.
    expect(elementSimilarity(els.a, els.b)).toBeCloseTo(1, 10);
  });

  it("returns 0 below the identity floor", () => {
    const els = makeModel({
      elements: [
        { name: "abc", label: "abc", technology: "Java" },
        { name: "xyz", label: "xyz", technology: "Java" },
      ],
    }).elements;
    expect(identifierSimilarity("abc", "xyz")).toBeLessThan(
      MIN_IDENTITY_SIMILARITY,
    );
    expect(elementSimilarity(els.abc, els.xyz)).toBe(0);
  });

  it("scores containment as a partial identifier match", () => {
    expect(identifierSimilarity("db", "customerDb")).toBeCloseTo(0.6, 10);
    expect(identifierSimilarity("order-db", "orderDb")).toBe(1);
    expect(identifierSimilarity("", "x")).toBe(0);
  });

  it("boundaries below the identity floor score 0", () => {
    const bnds = makeModel({
      boundaries: [
        { name: "abc", label: "abc", kind: "System" },
        { name: "xyz", label: "xyz", kind: "System" },
      ],
    }).boundaries;
    expect(boundarySimilarity(bnds.abc, bnds.xyz)).toBe(0);
  });

  it("boundaries with no evidence beyond identity score by identity alone", () => {
    const bnds = makeModel({
      boundaries: [
        { name: "a", label: "", kind: "System" },
        { name: "b", label: "", kind: "System" },
      ],
    }).boundaries;
    // Names "a" / "b" share nothing and labels are empty → floor.
    expect(boundarySimilarity(bnds.a, bnds.b)).toBe(0);
  });
});
