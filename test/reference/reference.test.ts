import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { load as loadCompose } from "../../src/formats/compose/load";
import { load as loadKubernetes } from "../../src/formats/kubernetes/load";
import { load as loadPlantuml } from "../../src/formats/plantuml/load";
import { load as loadStructurizr } from "../../src/formats/structurizr/load";
import type { Element, Model, Relation } from "../../src/model";

/**
 * aact against the tools whose files it reads. The `expected` files hold
 * what Structurizr, PlantUML, Docker Compose and Kustomize themselves make
 * of the same input; `pnpm reference:capture` asks them again. A mistake in
 * an expectation of ours can't hide here.
 */

const text = (value?: string): string => value ?? "";
const sorted = (tags: readonly string[]): string[] =>
  [...new Set(tags)].toSorted();
const casesOf = (kind: string, extension: string): string[] =>
  readdirSync(path.join(__dirname, kind))
    .filter((name) => name.endsWith(extension))
    .map((name) => name.slice(0, -extension.length));
const directoriesOf = (kind: string): string[] =>
  readdirSync(path.join(__dirname, kind)).filter((name) =>
    existsSync(path.join(__dirname, kind, name, "expected.yaml")),
  );
const read = <T>(...parts: string[]): T =>
  JSON.parse(readFileSync(path.join(__dirname, ...parts), "utf8")) as T;

interface Facts {
  readonly nodes: Record<string, unknown>;
  readonly relations: readonly unknown[];
}
const byText = (items: readonly unknown[]): unknown[] =>
  items
    .map((item) => JSON.stringify(item))
    .toSorted()
    .map((item) => JSON.parse(item) as unknown);

/** Elements and boundaries alike, each under `nameOf(name)`. */
const factsOf = (
  model: Model,
  nameOf: (name: string) => string,
  fact: (node: Element | Model["boundaries"][string]) => unknown,
  relation: (r: Relation) => object,
): Facts => {
  const nodes = [
    ...Object.values(model.elements),
    ...Object.values(model.boundaries),
  ];
  return {
    nodes: Object.fromEntries(nodes.map((n) => [nameOf(n.name), fact(n)])),
    relations: byText(
      nodes.flatMap((n) =>
        (n.relations ?? []).map((r) => ({
          from: nameOf(n.name),
          to: nameOf(r.to),
          ...relation(r),
        })),
      ),
    ),
  };
};

interface Exported {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly technology?: string;
  readonly url?: string;
  readonly group?: string;
  readonly tags?: string;
  readonly properties?: Record<string, string>;
  readonly perspectives?: readonly {
    name: string;
    description: string;
    value?: string;
  }[];
  readonly containers?: readonly Exported[];
  readonly components?: readonly Exported[];
  readonly relationships?: readonly (Omit<Exported, "name"> & {
    destinationId: string;
  })[];
}

describe("Structurizr DSL as structurizr-cli reads it", () => {
  const BUILT_IN = new Set([
    "Element",
    "Person",
    "Software System",
    "Container",
    "Component",
    "Relationship",
  ]);
  const tagsOf = (tags?: string): string[] =>
    sorted((tags ?? "").split(",").filter((t) => t && !BUILT_IN.has(t)));

  const exportedFacts = (model: {
    people?: readonly Exported[];
    softwareSystems?: readonly Exported[];
  }): Facts => {
    const nodes: Record<string, unknown> = {};
    const pathById = new Map<string, string>();
    const all: Exported[] = [];
    const visit = (e: Exported, parent?: string): void => {
      const at = parent === undefined ? e.name : `${parent}/${e.name}`;
      pathById.set(e.id, at);
      all.push(e);
      nodes[at] = {
        description: text(e.description),
        technology: text(e.technology),
        link: text(e.url),
        tags: tagsOf(e.tags),
        properties: {
          ...Object.fromEntries(
            Object.entries(e.properties ?? {}).filter(
              ([key]) => key !== "structurizr.dsl.identifier",
            ),
          ),
          ...(e.group ? { group: e.group } : {}),
          ...Object.fromEntries(
            (e.perspectives ?? []).flatMap((p) => [
              [`perspective.${p.name}`, p.description],
              ...(p.value ? [[`perspective.${p.name}.value`, p.value]] : []),
            ]),
          ),
        },
      };
      for (const c of [...(e.containers ?? []), ...(e.components ?? [])])
        visit(c, at);
    };
    for (const e of [...(model.people ?? []), ...(model.softwareSystems ?? [])])
      visit(e);
    return {
      nodes,
      relations: byText(
        all.flatMap((e) =>
          (e.relationships ?? []).map((r) => ({
            from: pathById.get(e.id),
            to: pathById.get(r.destinationId),
            description: text(r.description),
            technology: text(r.technology),
            tags: tagsOf(r.tags),
          })),
        ),
      ),
    };
  };

  it.each(casesOf("structurizr", ".dsl"))("%s", async (name) => {
    const { model } = await loadStructurizr(
      path.join(__dirname, "structurizr", `${name}.dsl`),
    );
    const parents = new Map(
      Object.values(model.boundaries).flatMap((b) =>
        [...b.elementNames, ...b.boundaryNames].map(
          (child) => [child, b.name] as const,
        ),
      ),
    );
    const pathOf = (at: string): string => {
      const { label } = model.elements[at] ?? model.boundaries[at];
      const parent = parents.get(at);
      return parent === undefined ? label : `${pathOf(parent)}/${label}`;
    };
    const facts = factsOf(
      model,
      pathOf,
      (n) => ({
        description: text(n.description),
        technology: text(n.technology),
        link: text(n.link),
        tags: sorted(n.tags),
        properties: Object.fromEntries(
          Object.entries(n.properties ?? {}).filter(([, value]) => value),
        ),
      }),
      (r) => ({
        description: text(r.description),
        technology: text(r.technology),
        tags: sorted(r.tags),
      }),
    );
    const expected = read<{ model: Parameters<typeof exportedFacts>[0] }>(
      "structurizr",
      `${name}.expected.json`,
    );
    expect(facts).toEqual(exportedFacts(expected.model));
  });
});

describe("C4-PlantUML as PlantUML draws it", () => {
  interface Drawn {
    readonly name: string;
    readonly from: string;
    readonly to: string;
    readonly label?: string;
    readonly technology?: string;
    readonly description?: string;
    readonly tags: readonly string[];
  }
  const DRAWN_KIND = /^(?:external_)?(?:person|system|container|component)$/;

  it.each(casesOf("plantuml", ".puml"))("%s", async (name) => {
    const { model } = await loadPlantuml(
      path.join(__dirname, "plantuml", `${name}.puml`),
    );
    const { nodes, relations } = read<Record<"nodes" | "relations", Drawn[]>>(
      "plantuml",
      `${name}.expected.json`,
    );
    const facts = factsOf(
      model,
      (at) => at,
      (n) => ({
        label: n.label,
        technology: text(n.technology),
        description: text(n.description),
        tags: sorted(n.tags),
      }),
      (r) => ({
        label: text(r.description),
        technology: text(r.technology),
        description: text(r.properties?.["plantuml.descr"]),
        tags: sorted(r.tags),
      }),
    );
    // `\\n` is a line break to PlantUML, too, but only when it draws.
    const drawn = (value?: string): string =>
      text(value).replaceAll(String.raw`\n`, "\n");
    const expected = ({ label, technology, description, tags }: Drawn) => ({
      label: drawn(label),
      technology: drawn(technology),
      description: drawn(description),
      tags: sorted(tags.filter((tag) => !DRAWN_KIND.test(tag))),
    });
    expect(facts).toEqual({
      nodes: Object.fromEntries(nodes.map((n) => [n.name, expected(n)])),
      relations: byText(
        relations.map((r) => ({ from: r.from, to: r.to, ...expected(r) })),
      ),
    });
  });
});

// Here the tool answers in the format it reads, all of it in one file.
describe.each([
  ["compose", "compose.yaml", loadCompose, "docker compose config"],
  ["kustomize", "", loadKubernetes, "kubectl kustomize"],
] as const)("%s", (kind, entry, load, tool) => {
  it.each(directoriesOf(kind))(
    `%s reads like the output of ${tool}`,
    async (name) => {
      const factsIn = async (file: string): Promise<Facts> => {
        const { model } = await load(path.join(__dirname, kind, name, file));
        return factsOf(
          model,
          (at) => at,
          (node) => ({
            ...node,
            sourceLocation: undefined,
            relations: undefined,
          }),
          (r) => ({ ...r, sourceLocation: undefined }),
        );
      };
      const facts = await factsIn(entry);
      expect(facts).toEqual(await factsIn("expected.yaml"));
      expect(Object.keys(facts.nodes).length).toBeGreaterThan(1);
    },
  );
});
