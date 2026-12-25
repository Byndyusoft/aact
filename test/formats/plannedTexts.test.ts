import fs from "node:fs/promises";
import os from "node:os";

import path from "pathe";

import { load as loadPlantuml } from "../../src/formats/plantuml/load";
import { load as loadStructurizr } from "../../src/formats/structurizr/load";

// `check --dry-run` loads what `--fix` would write: every read has to see it.

let dir: string;
const at = (name: string): string => path.join(dir, name);
const write = async (files: Record<string, string>): Promise<void> => {
  for (const [name, text] of Object.entries(files))
    await fs.writeFile(at(name), text);
};

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-planned-"));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

it("plantuml: the entry file and an include", async () => {
  await write({
    "a.puml": "@startuml\n!include b.puml\n@enduml\n",
    "b.puml": 'Container(old, "Old")\n',
  });
  const texts = new Map([
    [at("a.puml"), '@startuml\nContainer(a, "A")\n!include b.puml\n@enduml\n'],
    [at("b.puml"), 'Container(b, "B")\n'],
  ]);
  const { model } = await loadPlantuml(at("a.puml"), undefined, texts);
  expect(Object.keys(model.elements)).toEqual(["a", "b"]);
  const onDisk = await loadPlantuml(at("a.puml"));
  expect(Object.keys(onDisk.model.elements)).toEqual(["old"]);
});

it("structurizr: the entry file, an include and parents", async () => {
  await write({
    "a.dsl": "workspace extends base.dsl {\n model {\n !include b.dsl\n }\n}\n",
    "b.dsl": 'old = person "Old"\n',
    "base.dsl": "workspace {\n}\n",
    "json.dsl": "workspace extends base.json {\n}\n",
    "base.json": "{}",
  });
  const texts = new Map([
    [
      at("a.dsl"),
      'workspace extends base.dsl {\n model {\n a = person "A"\n !include b.dsl\n }\n}\n',
    ],
    [at("b.dsl"), 'b = person "B"\n'],
    [at("base.dsl"), 'workspace {\n model {\n c = person "C"\n }\n}\n'],
    [
      at("base.json"),
      '{"model":{"people":[{"id":"1","name":"D","properties":{"structurizr.dsl.identifier":"d"}}]}}',
    ],
  ]);
  const { model } = await loadStructurizr(at("a.dsl"), undefined, texts);
  expect(Object.keys(model.elements).toSorted()).toEqual(["a", "b", "c"]);
  const json = await loadStructurizr(at("json.dsl"), undefined, texts);
  expect(Object.keys(json.model.elements)).toEqual(["d"]);
});
