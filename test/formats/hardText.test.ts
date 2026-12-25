import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fc } from "@fast-check/vitest";

import { composeFormat } from "../../src/formats/compose";
import { kubernetesFormat } from "../../src/formats/kubernetes";
import { modelJsonFormat } from "../../src/formats/model-json";
import { plantumlFormat } from "../../src/formats/plantuml";
import { structurizrFormat } from "../../src/formats/structurizr";
import type { Format, FormatOutput } from "../../src/formats/types";
import type { Model } from "../../src/model";
import { hardTag, hardText, strayQuotes } from "../helpers/hardText";
import { makeModel } from "../helpers/makeModel";

// Hundreds of files written and read: slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

/**
 * What a format writes, it reads back: the same text, or a generate issue
 * that names the element or relation. Silent changes are the bugs.
 */

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aact-hard-text-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const maybe = <T>(value: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.option(value, { nil: undefined });

const texts = fc.record({
  description: maybe(hardText),
  technology: maybe(hardText),
  tags: fc.uniqueArray(hardTag, {
    maxLength: 2,
    selector: (tag) => tag.toLowerCase(),
  }),
});
const architecture = fc.record({
  elements: fc.uniqueArray(fc.record({ label: hardText, more: texts }), {
    minLength: 2,
    maxLength: 4,
    selector: ({ label }) => label.toLowerCase(),
  }),
  // Compose names an unlabelled dependency itself.
  relation: fc
    .tuple(texts, hardText)
    .map(([more, description]) => ({ ...more, description })),
});

let run = 0;
const reload = async (
  format: Format,
  { files }: FormatOutput,
): Promise<Model> => {
  const out = path.join(dir, String(++run));
  for (const file of files) {
    const target = path.join(out, file.path);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.content);
  }
  const entry = files.length === 1 ? path.join(out, files[0].path) : out;
  const { model } = await format.load!(entry);
  return model;
};

type Facts = Record<string, unknown>;
/** Some formats write an absent text as an empty one. */
const absent = (text?: string): string | undefined => text || undefined;
const factsOf = (model: Model): Record<string, Facts> => {
  const out: Record<string, Facts> = {};
  for (const e of Object.values(model.elements)) {
    out[e.name] = {
      label: e.label,
      description: absent(e.description),
      technology: absent(e.technology),
      tags: [...e.tags].toSorted(),
    };
    for (const r of e.relations) {
      out[`${e.name} -> ${r.to}`] = {
        description: absent(r.description),
        technology: absent(r.technology),
        tags: [...r.tags].toSorted(),
      };
    }
  }
  return out;
};

describe.each([
  ["plantuml", plantumlFormat],
  ["structurizr", structurizrFormat],
  ["compose", composeFormat],
  ["kubernetes", kubernetesFormat],
  ["model-json", modelJsonFormat],
] as const)("hard text in %s", (_, format) => {
  it("comes back the same, or generate says what does not", () =>
    fc.assert(
      fc.asyncProperty(architecture, async ({ elements, relation }) => {
        const model = makeModel({
          elements: elements.map(({ label, more }, i) => ({
            name: `e${i}`,
            label,
            ...more,
            relations: i === 0 ? [{ to: "e1", ...relation }] : [],
          })),
        });
        const output = format.generate!(model);
        if (format === plantumlFormat)
          expect(strayQuotes(output.files[0].content)).toEqual([]);
        const told = new Set(output.issues?.flatMap((i) => i.subjects));
        const before = factsOf(model);
        const after = factsOf(await reload(format, output));
        for (const name of told) {
          delete before[name];
          delete after[name];
        }
        expect(after).toEqual(before);
      }),
      { numRuns: 200 },
    ));
});
