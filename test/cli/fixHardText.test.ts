import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { fc } from "@fast-check/vitest";

import { executeCheck } from "../../src/cli/commands/check";
import { plantumlFormat } from "../../src/formats/plantuml";
import { structurizrFormat } from "../../src/formats/structurizr";
import type { Model } from "../../src/model";
import { hardTag, hardText, strayQuotes } from "../helpers/hardText";
import { makeModel } from "../helpers/makeModel";

// Hundreds of files written and read: slow on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

/** `--fix` rewrites lines people wrote: whatever is in them has to stay. */

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "aact-fix-text-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const RULES = { acl: true, crud: true, dbPerService: true, acyclic: true };

const said = fc.record({
  description: hardText,
  technology: fc.option(hardText, { nil: undefined }),
  tags: fc.uniqueArray(hardTag, {
    maxLength: 2,
    selector: (tag) => tag.toLowerCase(),
  }),
});
const architecture = fc.record({
  labels: fc.uniqueArray(hardText, {
    minLength: 5,
    maxLength: 5,
    selector: (label) => label.toLowerCase(),
  }),
  toDb: said,
  toRepo: said,
  toBank: said,
  hasRepo: fc.boolean(),
});

const descriptionsOf = (model: Model): (string | undefined)[] =>
  Object.values(model.elements).flatMap((e) =>
    e.relations.map((r) => r.description),
  );

const technologiesOf = (model: Model, skip = ""): (string | undefined)[] =>
  Object.values(model.elements).flatMap((e) =>
    e.relations.filter((r) => r.to !== skip).map((r) => r.technology),
  );

describe.each([
  ["a.puml", plantumlFormat, "plantuml"],
  ["a.dsl", structurizrFormat, "structurizr"],
] as const)("--fix on hard text in %s", (name, format, type) => {
  it("keeps every text, and has nothing left to do the second time", () =>
    fc.assert(
      fc.asyncProperty(
        architecture,
        async ({ labels, toDb, toRepo, toBank, hasRepo }) => {
          const [orders, repo, db, bank, web] = labels;
          const source = format.generate!(
            makeModel({
              elements: [
                {
                  name: "orders",
                  label: orders,
                  relations: [
                    { to: "orders_db", ...toDb },
                    { to: "bank", ...toBank },
                  ],
                },
                {
                  name: "web",
                  label: web,
                  relations: [{ to: "orders", ...toRepo }],
                },
                ...(hasRepo
                  ? [
                      {
                        name: "orders_repo",
                        label: repo,
                        relations: [{ to: "orders_db", description: "writes" }],
                      },
                    ]
                  : []),
                { name: "orders_db", label: db, kind: "ContainerDb" },
                { name: "bank", label: bank, kind: "System", external: true },
              ],
            }),
          ).files[0].content;
          const file = path.join(dir, name);
          await writeFile(file, source);
          const config = { source: { type, path: file }, rules: RULES };
          const { model: before } = await format.load!(file);

          const { data, diagnostics } = await executeCheck(config, {
            fix: true,
          });
          expect(diagnostics?.filter((d) => d.severity === "error")).toEqual(
            [],
          );
          expect(data.fixesApplied?.count).toBeGreaterThan(0);

          const { model: after } = await format.load!(file);
          for (const { name: id, label, tags } of Object.values(
            before.elements,
          )) {
            expect(after.elements[id].label).toBe(label);
            expect(after.elements[id].tags).toEqual(
              expect.arrayContaining([...tags]),
            );
          }
          expect(descriptionsOf(after)).toEqual(
            expect.arrayContaining(descriptionsOf(before)),
          );
          // The technology of `orders -> db` is the database's: it stays behind
          // when an existing repo takes the call over.
          expect(technologiesOf(after)).toEqual(
            expect.arrayContaining(
              technologiesOf(before, hasRepo ? "orders_db" : ""),
            ),
          );

          const fixed = await readFile(file, "utf8");
          if (type === "plantuml") expect(strayQuotes(fixed)).toEqual([]);
          await executeCheck(config, { fix: true });
          expect(await readFile(file, "utf8")).toBe(fixed);
        },
      ),
      { numRuns: 100 },
    ));
});
