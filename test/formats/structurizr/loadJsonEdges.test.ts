import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { generate } from "../../../src/formats/structurizr/generate";
import { load } from "../../../src/formats/structurizr/load";
import type { LoadResult } from "../../../src/formats/types";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "aact-sjson-"));
});

let n = 0;
const loadJson = async (workspace: unknown): Promise<LoadResult> => {
  const file = path.join(dir, `w${n++}.json`);
  await writeFile(file, JSON.stringify(workspace), "utf8");
  return load(file);
};

const codes = (r: LoadResult): string[] =>
  r.issues.map((i) => (i.kind === "loader-warning" ? i.code : i.kind));

describe("structurizr workspace.json — edge cases", () => {
  it("marks a person external from `location` or the tag", async () => {
    const { model } = await loadJson({
      model: {
        people: [
          { id: "1", name: "A", location: "External" },
          { id: "2", name: "B", tags: "Element,Person,External" },
          { id: "3", name: "C", location: "Internal" },
        ],
      },
    });
    expect(model.elements["1"].external).toBe(true);
    expect(model.elements["2"].external).toBe(true);
    expect(model.elements["2"].tags).toEqual([]);
    expect(model.elements["3"].external).toBe(false);
  });

  it("keeps an external system's containers and their relationships", async () => {
    const result = await loadJson({
      model: {
        people: [
          {
            id: "1",
            name: "U",
            relationships: [{ id: "r1", sourceId: "1", destinationId: "3" }],
          },
        ],
        softwareSystems: [
          {
            id: "2",
            name: "Ext",
            location: "External",
            containers: [
              {
                id: "3",
                name: "Ext API",
                components: [{ id: "4", name: "Store", technology: "Redis" }],
              },
              { id: "5", name: "Ext UI" },
            ],
          },
        ],
      },
    });
    const { model } = result;
    expect(model.boundaries["2"].boundaryNames).toEqual(["3"]);
    expect(model.boundaries["2"].elementNames).toEqual(["5"]);
    expect(model.elements["4"]).toMatchObject({
      kind: "ComponentDb",
      external: true,
    });
    expect(model.elements["5"].external).toBe(true);
    expect(model.elements["1"].relations[0].to).toBe("3");
    expect(result.issues).toEqual([]);
  });

  it("reports colliding names instead of keeping one silently", async () => {
    const result = await loadJson({
      model: {
        softwareSystems: [
          {
            id: "1",
            name: "A",
            properties: { "structurizr.dsl.identifier": "a" },
          },
          {
            id: "2",
            name: "B",
            properties: { "structurizr.dsl.identifier": "a" },
          },
        ],
      },
    });
    expect(result.issues).toContainEqual({
      kind: "duplicate-element-name",
      name: "a",
    });
  });

  it("skips and reports elements without an id", async () => {
    const result = await loadJson({
      model: {
        people: [{ name: "P" }],
        softwareSystems: [
          {
            name: "S",
            containers: [
              { id: "c", name: "C", components: [{ id: "x", name: "X" }] },
            ],
          },
          { id: 7, name: "Numeric" },
        ],
      },
    });
    expect(Object.keys(result.model.elements)).toEqual(["7"]);
    expect(codes(result)).toEqual(["element-missing-id", "element-missing-id"]);
    expect(result.issues[1]).toMatchObject({
      element: "S",
      message: expect.stringContaining("2 element(s) nested in it"),
    });
  });

  it("names an id-less element without a name generically", async () => {
    const result = await loadJson({ model: { softwareSystems: [{}] } });
    expect(result.issues[0]).toMatchObject({
      code: "element-missing-id",
      message: expect.stringMatching(/^A software system has no "id"/),
    });
    expect(result.issues[0]).not.toHaveProperty("element");
  });

  it("loads customElements as Containers", async () => {
    const result = await loadJson({
      model: {
        customElements: [
          {
            id: "5",
            name: "Thing",
            metadata: "IoT",
            description: "d",
            tags: "Element,hw",
          },
        ],
        softwareSystems: [
          {
            id: "1",
            name: "S",
            relationships: [{ id: "r", sourceId: "1", destinationId: "5" }],
          },
        ],
      },
    });
    expect(result.model.elements["5"]).toEqual({
      name: "5",
      label: "Thing",
      kind: "Container",
      external: false,
      description: "d",
      tags: ["hw"],
      relations: [],
    });
    expect(result.issues).toEqual([]);
  });

  it("drops relationships to deployment elements with a clear code", async () => {
    const result = await loadJson({
      model: {
        softwareSystems: [
          {
            id: "1",
            name: "S",
            containers: [
              {
                id: "2",
                name: "API",
                relationships: [
                  { id: "r", sourceId: "2", destinationId: "99" },
                  { id: "r2", sourceId: "2", destinationId: "12" },
                ],
              },
            ],
          },
        ],
        deploymentNodes: [
          {
            id: "10",
            children: [{ id: "11", softwareSystemInstances: [{ id: "12" }] }],
            infrastructureNodes: [{ id: "99" }],
            containerInstances: [{ id: "13" }],
          },
        ],
      },
    });
    expect(result.model.elements["2"].relations).toEqual([]);
    expect(codes(result)).toEqual([
      "relationship-to-deployment-element",
      "relationship-to-deployment-element",
    ]);
  });

  it("reads perspectives as an array or as an object", async () => {
    const { model } = await loadJson({
      model: {
        softwareSystems: [
          {
            id: "1",
            name: "A",
            perspectives: [
              {
                name: "Sec",
                description: "TLS",
                value: "high",
                url: "https://x",
              },
              { description: "no name" },
            ],
          },
          {
            id: "2",
            name: "B",
            perspectives: { Ops: { description: "runbook" } },
          },
        ],
      },
    });
    expect(model.elements["1"].properties).toEqual({
      "perspective.Sec": "TLS",
      "perspective.Sec.value": "high",
      "perspective.Sec.url": "https://x",
    });
    expect(model.elements["2"].properties).toEqual({
      "perspective.Ops": "runbook",
      "perspective.Ops.value": "",
    });
  });

  it("fills workspace metadata, ignoring Structurizr's placeholders", async () => {
    const named = await loadJson({ name: "Shop", description: "d", model: {} });
    expect(named.model.workspace).toEqual({ name: "Shop", description: "d" });
    const unnamed = await loadJson({
      name: "Name",
      description: "Description",
      model: {},
    });
    expect(unnamed.model.workspace).toBeUndefined();
    const half = await loadJson({
      name: "Name",
      description: "Real",
      model: {},
    });
    expect(half.model.workspace).toEqual({ description: "Real" });
  });

  it.each<[string, unknown, RegExp]>([
    ["a non-object root", [], /"\(root\)" must be an object, got an array/],
    ["a missing model", {}, /"model" must be an object, got undefined/],
    [
      "a model that is null",
      { model: null },
      /"model" must be an object, got null/,
    ],
    [
      "components given as a string",
      {
        model: {
          softwareSystems: [
            { id: "1", containers: [{ id: "2", components: "x" }] },
          ],
        },
      },
      /"model\.softwareSystems\[0\]\.containers\[0\]\.components" must be an array, got string/,
    ],
    [
      "a relationship that is not an object",
      { model: { people: [{ id: "1", relationships: [1] }] } },
      /"model\.people\[0\]\.relationships\[0\]" must be an object, got number/,
    ],
    [
      "a malformed deployment node",
      {
        model: {
          deploymentNodes: [{ children: [{ infrastructureNodes: {} }] }],
        },
      },
      /"model\.deploymentNodes\[0\]\.children\[0\]\.infrastructureNodes" must be an array, got an object/,
    ],
  ])("rejects %s with the JSON path", async (_, workspace, message) => {
    await expect(loadJson(workspace)).rejects.toThrow(message);
  });

  it.each([
    ["a list", [{ name: "Security" }]],
    ["an object", { Security: {} }],
  ])(
    "reads a perspective without a description, writes one Structurizr accepts: %s",
    async (_, perspectives) => {
      const { model } = await loadJson({
        model: { softwareSystems: [{ id: "1", name: "S", perspectives }] },
      });
      expect(model.elements["1"].properties).toEqual({
        "perspective.Security": "",
        "perspective.Security.value": "",
      });
      const { files, issues } = generate(model);
      expect(files[0].content).toContain('Security "-" ""');
      expect(issues).toEqual([
        expect.objectContaining({ code: "texts-changed", subjects: ["1"] }),
      ]);
    },
  );
});
