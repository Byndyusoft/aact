import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { modelJsonFormat } from "../../../src/formats/model-json";
import type { LoadResult } from "../../../src/formats/types";

const dir = mkdtempSync(path.join(tmpdir(), "aact-model-json-validate-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let counter = 0;
const loadJson = async (doc: unknown): Promise<LoadResult> => {
  const file = path.join(dir, `m${counter++}.aact.json`);
  writeFileSync(file, JSON.stringify(doc), "utf8");
  return modelJsonFormat.load!(file);
};

const canonical = (model: Record<string, unknown>) => ({
  schemaVersion: 1,
  model: { boundaries: {}, rootBoundaryNames: [], ...model },
});

const el = (extra: Record<string, unknown> = {}) => ({
  name: "a",
  label: "A",
  kind: "Container",
  external: false,
  description: "",
  tags: [],
  relations: [],
  ...extra,
});

const pos = { line: 1, col: 1, offset: 0 };

describe("model-json load — shape validation", () => {
  it.each<[string, Record<string, unknown>, RegExp]>([
    [
      "elements as an array",
      { elements: [el()] },
      /"model\.elements": expected an object keyed by name, got an array/,
    ],
    [
      "a null element",
      { elements: { a: null } },
      /"model\.elements\.a": .*null/,
    ],
    [
      "a kind outside the enum",
      { elements: { a: el({ kind: "Mystery" }) } },
      /"model\.elements\.a\.kind"/,
    ],
    [
      "a non-boolean external",
      { elements: { a: el({ external: "yes" }) } },
      /"model\.elements\.a\.external"/,
    ],
    [
      "tags as a string",
      { elements: { a: el({ tags: "x" }) } },
      /"model\.elements\.a\.tags"/,
    ],
    [
      "a numeric property",
      { elements: { a: el({ properties: { x: 1 } }) } },
      /"model\.elements\.a\.properties\.x"/,
    ],
    [
      "line 0",
      {
        elements: {
          a: el({
            sourceLocation: { file: "x", start: { ...pos, line: 0 }, end: pos },
          }),
        },
      },
      /"model\.elements\.a\.sourceLocation\.start\.line"/,
    ],
    [
      "a partial location",
      {
        elements: {
          a: el({
            relations: [{ to: "a", tags: [], sourceLocation: { file: "x" } }],
          }),
        },
      },
      /"model\.elements\.a\.relations\[0\]\.sourceLocation\.start"/,
    ],
    [
      "a location that is a string",
      { elements: { a: el({ sourceLocation: "oops" }) } },
      /"model\.elements\.a\.sourceLocation"/,
    ],
    [
      "a name that differs from its key",
      { elements: { a: el({ name: "zzz" }) } },
      /"model\.elements\.a\.name": "zzz" does not match its key "a"/,
    ],
    [
      "a boundary with a bad kind",
      { elements: {}, boundaries: { s: { kind: "Nope" } } },
      /"model\.boundaries\.s\.kind"/,
    ],
    [
      "non-string root names",
      { elements: {}, rootBoundaryNames: [1] },
      /"model\.rootBoundaryNames\[0\]"/,
    ],
    [
      "a non-object workspace",
      { elements: {}, workspace: "w" },
      /"model\.workspace"/,
    ],
    [
      "a key that needs quoting",
      { elements: { "a b": null } },
      /"model\.elements\["a b"\]"/,
    ],
  ])("rejects %s with the JSON path", async (_, model, message) => {
    await expect(loadJson(canonical(model))).rejects.toThrow(message);
  });

  it("fills omitted optional fields so the model is schema-shaped", async () => {
    const { model } = await loadJson(
      canonical({
        elements: {
          a: { kind: "Container", relations: [{ to: "b" }] },
          b: { kind: "ContainerDb" },
        },
        boundaries: { s: { kind: "System", elementNames: ["a"] } },
        rootBoundaryNames: ["s"],
      }),
    );
    expect(model.elements.a).toEqual({
      name: "a",
      label: "a",
      kind: "Container",
      external: false,
      description: "",
      tags: [],
      relations: [{ to: "b", tags: [] }],
    });
    expect(model.boundaries.s).toEqual({
      name: "s",
      label: "s",
      kind: "System",
      tags: [],
      elementNames: ["a"],
      boundaryNames: [],
    });
  });

  it("treats keys like __proto__ as ordinary element names", async () => {
    const doc = JSON.parse(
      '{"schemaVersion":1,"model":{"elements":{"__proto__":{"kind":"Container"}},"boundaries":{},"rootBoundaryNames":[]}}',
    ) as unknown;
    const { model } = await loadJson(doc);
    expect(Object.keys(model.elements)).toEqual(["__proto__"]);
  });

  it("names the envelope path for `aact model --json` input", async () => {
    await expect(
      loadJson({
        schemaVersion: 1,
        command: "model",
        data: {
          model: { elements: { a: 1 }, boundaries: {}, rootBoundaryNames: [] },
        },
      }),
    ).rejects.toThrow(/"data\.model\.elements\.a"/);
  });

  it("names the field for a raw model", async () => {
    await expect(
      loadJson({
        elements: { a: el({ tags: 1 }) },
        boundaries: {},
        rootBoundaryNames: [],
      }),
    ).rejects.toThrow(/"elements\.a\.tags"/);
  });

  it("keeps only well-formed duplicate-identifier issues from an envelope", async () => {
    const { issues } = await loadJson({
      schemaVersion: 1,
      command: "model",
      data: {
        model: { elements: {}, boundaries: {}, rootBoundaryNames: [] },
        issues: [
          { kind: "duplicate-identifier", identifier: "x" },
          { kind: "duplicate-identifier" },
          "junk",
        ],
      },
    });
    expect(issues).toEqual([{ kind: "duplicate-identifier", identifier: "x" }]);
  });

  it("reports an array at the top level as an array", async () => {
    await expect(loadJson([])).rejects.toThrow(/got an array/);
  });

  it("quotes a string schemaVersion", async () => {
    await expect(
      loadJson({
        schemaVersion: "1",
        model: { elements: {}, boundaries: {}, rootBoundaryNames: [] },
      }),
    ).rejects.toThrow(/unsupported schemaVersion "1"/);
  });
});
