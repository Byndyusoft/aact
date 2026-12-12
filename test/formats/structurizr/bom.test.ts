import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

import path from "pathe";

import { load as loadModelJson } from "../../../src/formats/model-json/load";
import { load } from "../../../src/formats/structurizr/load";

// Windows editors save with a UTF-8 BOM; aact must load such files.
const BOM = "﻿";

const tmp = async (name: string, content: string | Buffer) => {
  const dir = await mkdtemp(path.join(tmpdir(), "aact-bom-"));
  const file = path.join(dir, name);
  await writeFile(file, content);
  return { dir, file };
};

const utf16le = (text: string): Buffer =>
  Buffer.concat([Buffer.from([0xFF, 0xFE]), Buffer.from(text, "utf16le")]);

describe("UTF-8 byte-order mark", () => {
  it("loads a .dsl file that starts with a BOM, offsets still on disk text", async () => {
    const src = `${BOM}workspace {\n  model {\n    a = softwareSystem "A"\n  }\n}\n`;
    const { file } = await tmp("workspace.dsl", src);
    const result = await load(file);
    const loc = result.model.elements["a"]?.sourceLocation;
    expect(loc).toBeDefined();
    expect(src.slice(loc!.start.offset, loc!.end.offset)).toBe(
      'a = softwareSystem "A"',
    );
    expect(loc!.start.line).toBe(3);
  });

  it("loads an !include'd .dsl file that starts with a BOM", async () => {
    const { dir, file } = await tmp(
      "workspace.dsl",
      `${BOM}workspace {\n  model {\n    !include people.dsl\n  }\n}\n`,
    );
    const inc = `${BOM}u = person "User"\n`;
    await writeFile(path.join(dir, "people.dsl"), inc);
    const result = await load(file);
    const loc = result.model.elements["u"]?.sourceLocation;
    expect(loc?.file).toBe(path.join(dir, "people.dsl"));
    expect(inc.slice(loc!.start.offset, loc!.end.offset)).toBe(
      'u = person "User"',
    );
  });

  it("loads a workspace.json that starts with a BOM", async () => {
    const { file } = await tmp(
      "workspace.json",
      `${BOM}${JSON.stringify({
        model: { people: [{ id: "1", name: "User" }] },
      })}`,
    );
    const result = await load(file);
    expect(Object.keys(result.model.elements)).toHaveLength(1);
  });

  it("loads a model-json file that starts with a BOM", async () => {
    const { file } = await tmp(
      "arch.aact.json",
      `${BOM}${JSON.stringify({
        elements: {},
        boundaries: {},
        rootBoundaryNames: [],
      })}`,
    );
    const result = await loadModelJson(file);
    expect(result.model.elements).toEqual({});
  });

  it.each([
    ["workspace.dsl", load],
    ["workspace.json", load],
    ["arch.aact.json", loadModelJson],
  ] as const)("names UTF-16 as the problem for %s", async (name, loader) => {
    const { file } = await tmp(name, utf16le("workspace {}"));
    await expect(loader(file)).rejects.toThrow(/UTF-16.*save it as UTF-8/u);
  });

  it("names UTF-16 big-endian as the problem too", async () => {
    const { file } = await tmp(
      "workspace.dsl",
      Buffer.from([0xFE, 0xFF, 0x00, 0x7B]),
    );
    await expect(load(file)).rejects.toThrow(/UTF-16/u);
  });
});
