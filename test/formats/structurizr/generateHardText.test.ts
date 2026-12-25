import { fc } from "@fast-check/vitest";

import { generate } from "../../../src/formats/structurizr/generate";
import { parseSource } from "../../../src/formats/structurizr/parser";
import type { Boundary, Element, Model, Relation } from "../../../src/model";
import { buildModel } from "../../../src/model";
import { hardTag, hardText } from "../../helpers/hardText";

/**
 * The whole nesting Structurizr DSL has — group, system, container,
 * component — with hard text in every slot: DSL → Model → DSL loses
 * nothing, or generate names what it lost.
 */

const maybe = <T>(value: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> =>
  fc.option(value, { nil: undefined });

const url = fc.oneof(
  hardText,
  hardText.map((text) => `https://example.org/${encodeURI(text)}`),
);

const properties = fc
  .record({
    plain: fc.dictionary(hardText, hardText, { maxKeys: 2 }),
    perspectives: fc.dictionary(
      hardText,
      fc.record({
        description: hardText,
        value: fc.oneof(fc.constant(""), hardText),
        url: maybe(url),
      }),
      { maxKeys: 2 },
    ),
  })
  .map(({ plain, perspectives }) => {
    const out: Record<string, string> = { ...plain };
    for (const [name, p] of Object.entries(perspectives)) {
      out[`perspective.${name}`] = p.description;
      out[`perspective.${name}.value`] = p.value;
      if (p.url) out[`perspective.${name}.url`] = p.url;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  });

const facts = fc.record({
  description: maybe(hardText),
  technology: maybe(hardText),
  tags: fc.uniqueArray(fc.oneof({ weight: 9, arbitrary: hardTag }, hardText), {
    maxLength: 2,
    selector: (tag) => tag.toLowerCase(),
  }),
  link: maybe(url),
  properties,
});
const node = fc.record({ label: hardText, group: maybe(hardText), facts });

const model = fc
  .record({
    labels: fc.uniqueArray(hardText, {
      minLength: 7,
      maxLength: 7,
      selector: (label) => label.toLowerCase(),
    }),
    nodes: fc.array(node, { minLength: 7, maxLength: 7 }),
    relations: fc.uniqueArray(
      fc.record({
        from: fc.integer({ min: 0, max: 6 }),
        to: fc.integer({ min: 0, max: 6 }),
        facts,
      }),
      { maxLength: 4, selector: ({ from, to }) => `${from} ${to}` },
    ),
  })
  .map(({ labels, nodes, relations }): Model => {
    const names = ["shop", "api", "core", "store", "web", "user", "mail"];
    const of = (i: number) => {
      const { technology, ...rest } = nodes[i].facts;
      const { group } = nodes[i];
      const own: Relation[] = relations
        .filter((r) => r.from === i && r.to !== i)
        // Not between an element and what is inside it.
        .filter((r) => !(r.from < 4 && r.to < 5 && (r.from < 2 || r.to < 2)))
        .map((r) => ({ to: names[r.to], ...r.facts }));
      return {
        name: names[i],
        label: labels[i],
        ...rest,
        ...(i > 0 && i < 5 ? { technology } : {}),
        properties: group ? { ...rest.properties, group } : rest.properties,
        relations: own,
      };
    };
    const element = (i: number, kind: Element["kind"]): Element => ({
      ...of(i),
      kind,
      external: false,
      description: nodes[i].facts.description ?? "",
    });
    const boundary = (
      i: number,
      kind: Boundary["kind"],
      elementNames: string[],
      boundaryNames: string[] = [],
    ): Boundary => ({ ...of(i), kind, elementNames, boundaryNames });
    return buildModel({
      elements: [
        element(2, "Component"),
        element(3, "Component"),
        element(4, "Container"),
        element(5, "Person"),
        element(6, "System"),
      ],
      boundaries: [
        boundary(0, "System", ["web"], ["api"]),
        boundary(1, "Container", ["core", "store"]),
      ],
      rootBoundaryNames: ["shop"],
    }).model;
  });

const factsOf = (m: Model): Record<string, unknown> => {
  const out: Record<string, unknown> = {};
  const add = (name: string, x: Element | Boundary | Relation): void => {
    out[name] = {
      ...("label" in x ? { label: x.label, kind: x.kind } : {}),
      description: x.description || undefined,
      technology: x.technology || undefined,
      tags: [...x.tags].toSorted(),
      link: x.link,
      properties: x.properties,
    };
  };
  for (const e of [
    ...Object.values(m.elements),
    ...Object.values(m.boundaries),
  ]) {
    add(e.name, e);
    for (const r of e.relations ?? []) add(`${e.name} -> ${r.to}`, r);
  }
  for (const b of Object.values(m.boundaries)) {
    out[`in ${b.name}`] = [...b.elementNames, ...b.boundaryNames].toSorted();
  }
  return out;
};

const told = (m: Model): ReadonlySet<string> =>
  new Set(generate(m).issues?.flatMap((i) => i.subjects));

/** The words of a line, by the rules of the reference `Tokenizer`. */
const wordsOf = (line: string): { text: string; isQuoted: boolean }[] =>
  [...line.matchAll(/"(?<quoted>(?:[^"\\]|\\"|\\(?!"))*)"|[^\s"]\S*/g)].map(
    (m) => ({
      text: (m.groups?.quoted ?? m[0])
        .replaceAll(String.raw`\"`, '"')
        .replaceAll(String.raw`\n`, "\n"),
      isQuoted: m[0].startsWith('"'),
    }),
  );

/** Quoted words Structurizr takes for syntax, and urls it refuses. */
const misreadIn = (dsl: string): string[] =>
  dsl.split("\n").filter((line) => {
    const words = wordsOf(line);
    const quoted = (i: number): string | undefined => {
      const word = words.at(i);
      return word?.isQuoted ? word.text : undefined;
    };
    const isBlock = line.endsWith("{");
    const isStatement = /^\s*[\w.]+ (?:=|->) /.test(line);
    return (
      /^(?:\}$|\/\*)/.test(quoted(0) ?? "") ||
      (words.length > 2 && quoted(1) === "=") ||
      (isBlock &&
        ((words[0].text === "group" && quoted(1) === "->") ||
          (words[1].text === "=" && quoted(3) === "->"))) ||
      (isStatement && quoted(-1) === "{") ||
      (words[0]?.text === "url" &&
        !/^https:\/\/example\.org\//.test(quoted(1) ?? ""))
    );
  });

describe("Structurizr generator — hard text everywhere", () => {
  it("comes back the same, or generate says what does not", () => {
    fc.assert(
      fc.property(model, (before) => {
        const text = generate(before).files[0].content;
        expect(misreadIn(text)).toEqual([]);
        const { model: after, parseErrors } = parseSource(text, "out.dsl");
        expect(parseErrors).toEqual([]);
        const lost = told(before);
        const kept = (m: Model) =>
          Object.fromEntries(
            Object.entries(factsOf(m)).filter(([name]) => !lost.has(name)),
          );
        expect(kept(after)).toEqual(kept(before));
        // What was read back is written the same again.
        if (lost.size === 0) {
          expect(generate(after).files[0].content).toBe(text);
        }
      }),
      { numRuns: 200 },
    );
  });
});
