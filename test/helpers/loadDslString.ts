import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { load as loadStructurizr } from "../../src/formats/structurizr/load";
import type { Model } from "../../src/model";

/**
 * Load a Structurizr DSL snippet through the real loader — the DSL
 * counterpart of `loadPumlString`, for fixes that must round-trip
 * (hierarchical identifiers, nested relationships).
 */
export const loadDslString = async (dsl: string): Promise<Model> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-loaddsl-"));
  const file = path.join(dir, "workspace.dsl");
  try {
    await fs.writeFile(file, dsl);
    return (await loadStructurizr(file)).model;
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
};
