import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { generate } from "../../../src/formats/kubernetes/generate";
import { load } from "../../../src/formats/kubernetes/load";
import { load as loadPlantuml } from "../../../src/formats/plantuml/load";
import { load as loadStructurizr } from "../../../src/formats/structurizr/load";
import type { FormatOutput } from "../../../src/formats/types";

/**
 * generate → load → generate must be a fixed point over every example
 * the repo ships: whatever `generate` writes, `load` has to read back
 * into a model that generates byte-identical manifests.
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

const asMap = (out: FormatOutput): Record<string, string> =>
  Object.fromEntries(out.files.map((f) => [f.path, f.content]));

describe("kubernetes generate → load → generate is a fixed point", () => {
  it.each(EXAMPLES)("%s", async (example) => {
    const { model } = await loadSource(path.join(root, example));
    const first = generate(model);

    const dir = await mkdtemp(path.join(tmpdir(), "aact-k8s-fixpoint-"));
    for (const f of first.files)
      await writeFile(path.join(dir, f.path), f.content);
    const { model: reloaded } = await load(dir);

    expect(asMap(generate(reloaded))).toEqual(asMap(first));
  });
});
