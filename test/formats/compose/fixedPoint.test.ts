import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { foldContainers } from "../../../src/formats/_shared/foldContainers";
import { generate } from "../../../src/formats/compose/generate";
import { load } from "../../../src/formats/compose/load";
import { load as loadPlantuml } from "../../../src/formats/plantuml/load";
import { load as loadStructurizr } from "../../../src/formats/structurizr/load";

/**
 * generate → load → generate must be a fixed point over every example
 * the repo ships, and what a service carries (kind, label, technology,
 * description, tags, link) must come back exactly.
 */

const root = path.resolve(import.meta.dirname, "../../..");

const EXAMPLES = [
  "examples/ecommerce-structurizr/workspace.dsl",
  "examples/ecommerce-structurizr/workspace.json",
  "examples/violations-demo/workspace.dsl",
  "examples/violations-demo/workspace.json",
  "examples/library-api/architecture.dsl",
  "examples/library-api/architecture-fixed.dsl",
  "examples/kubernetes-drift/architecture.dsl",
  "examples/custom-rules/architecture.puml",
  "examples/dotnet-monolith/architecture.puml",
  "fixtures/architecture/workspace.json",
  "fixtures/architecture/C4L2.puml",
  "fixtures/architecture/boundaries.puml",
  "fixtures/architecture/common-reuse.puml",
];

const loadSource = (file: string) =>
  file.endsWith(".puml") ? loadPlantuml(file) : loadStructurizr(file);

const SERVICE_FIELDS = [
  "kind",
  "label",
  "technology",
  "description",
  "tags",
  "link",
] as const;

describe("compose generate → load → generate is a fixed point", () => {
  it.each(EXAMPLES)("%s", async (example) => {
    const { model } = await loadSource(path.join(root, example));
    const first = generate(model);

    const dir = await mkdtemp(path.join(tmpdir(), "aact-compose-fixpoint-"));
    const file = path.join(dir, first.files[0].path);
    await writeFile(file, first.files[0].content);
    const { model: reloaded } = await load(file);

    expect(generate(reloaded).files).toEqual(first.files);
    for (const [name, el] of Object.entries(reloaded.elements)) {
      if (el.technology === "AI model") continue;
      // A container with components is one service.
      const source =
        model.elements[name] ??
        foldContainers(model).workloads.find((w) => w.name === name);
      for (const field of SERVICE_FIELDS) {
        // An empty technology reads back as none (labels can't pin "").
        const want =
          field === "technology" ? source[field] || undefined : source[field];
        expect([name, field, el[field]]).toEqual([name, field, want]);
      }
    }
  });
});
