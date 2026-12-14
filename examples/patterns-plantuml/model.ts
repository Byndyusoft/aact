// In an application import these from "aact".
import type { Model, Relation } from "../../src";
import { canLoad, getElement, plantumlFormat } from "../../src";

export async function loadExample(file: string): Promise<Model> {
  if (!canLoad(plantumlFormat)) throw new Error("Missing PlantUML loader");
  const { model, issues } = await plantumlFormat.load(
    `examples/patterns-plantuml/${file}`,
  );
  if (issues.length > 0) throw new Error(JSON.stringify(issues));
  return model;
}

export function required(model: Model, name: string) {
  const element = getElement(model, name);
  if (!element) throw new Error(`Missing element: ${name}`);
  return element;
}

type Mode = "ro" | "rw" | "async" | "no-wait";

// The presence of "ro" alone is insufficient if the edge also grants writes.
export function hasMode(edge: Relation, mode: Mode) {
  const opposite = {
    ro: "rw",
    rw: "ro",
    async: "sync",
    "no-wait": "waits-for-reply",
  };
  return edge.tags.includes(mode) && !edge.tags.includes(opposite[mode]);
}

export function hasLink(model: Model, from: string, to: string, tag?: Mode) {
  required(model, to);
  return required(model, from).relations.some(
    (r) => r.to === to && (!tag || hasMode(r, tag)),
  );
}

// Negative examples change a single element's outgoing edges in memory.
// The original diagram and the other tests are unaffected.
export function withLinks(
  model: Model,
  from: string,
  relations: readonly Relation[],
): Model {
  const source = required(model, from);
  for (const r of relations) required(model, r.to);
  return {
    ...model,
    elements: { ...model.elements, [from]: { ...source, relations } },
  };
}

export function withExtraLink(
  model: Model,
  from: string,
  to: string,
  ...tags: string[]
) {
  return withLinks(model, from, [
    ...required(model, from).relations,
    { to, tags },
  ]);
}
