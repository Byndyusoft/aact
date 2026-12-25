/**
 * The expression language of `!elements` / `!relationships`
 * (`ExpressionParser` in the reference): what a selector picks from the
 * model built so far.
 */

import type { Boundary, Element, Relation } from "../../../model";

/** An element as Structurizr sees it — aact keeps an element with
 *  children as a Boundary, the rest as an Element. */
export interface SelectableElement {
  readonly name: string;
  readonly label: string;
  readonly type:
    "person" | "softwaresystem" | "container" | "component" | "custom";
  readonly tags: readonly string[];
  readonly technology?: string;
  readonly properties?: Readonly<Record<string, string>>;
  readonly parent?: string;
}

export interface SelectableRelation {
  readonly from: string;
  readonly relation: Relation;
}

export interface SelectorScope {
  readonly elements: readonly SelectableElement[];
  readonly relations: readonly SelectableRelation[];
  /** Name of the element `ref` refers to. */
  readonly resolve: (ref: string) => string | undefined;
  /** Members of the group `ref` refers to. */
  readonly group: (ref: string) => readonly string[] | undefined;
  /** The relation declared as `ref = a -> b`. */
  readonly relation: (ref: string) => readonly SelectableRelation[];
  /** Whether `relation` implies relations between the parents of its ends. */
  readonly implies: (relation: Relation) => boolean;
}

export interface Selection {
  readonly elements: ReadonlySet<SelectableElement>;
  readonly relations: ReadonlySet<SelectableRelation>;
}

export class SelectorError extends Error {}

const ARROW = "->";

/** Tags Structurizr puts on everything; aact does not store them. */
const DEFAULT_TAGS: Readonly<
  Record<SelectableElement["type"], readonly string[]>
> = {
  person: ["Element", "Person"],
  softwaresystem: ["Element", "Software System"],
  container: ["Element", "Container"],
  component: ["Element", "Component"],
  custom: ["Element"],
};

const TYPE_OF_KIND: Readonly<Record<string, SelectableElement["type"]>> = {
  Person: "person",
  System: "softwaresystem",
  Container: "container",
  ContainerDb: "container",
  ContainerQueue: "container",
  Component: "component",
  ComponentDb: "component",
  ComponentQueue: "component",
};

/** Everything selectable among what is declared before a selector. */
export const selectables = (
  elements: readonly Element[],
  boundaries: readonly Boundary[],
  customElements: ReadonlySet<string>,
): SelectableElement[] => {
  const parents = new Map<string, string>();
  for (const b of boundaries) {
    for (const child of [...b.elementNames, ...b.boundaryNames]) {
      parents.set(child, b.name);
    }
  }
  return [
    ...boundaries.map((b) => ({
      ...b,
      type: TYPE_OF_KIND[b.kind] ?? "softwaresystem",
      parent: parents.get(b.name),
    })),
    ...elements.map((e) => ({
      ...e,
      type: customElements.has(e.name)
        ? ("custom" as const)
        : (TYPE_OF_KIND[e.kind] ?? "container"),
      parent: parents.get(e.name),
    })),
  ];
};

const CANONICAL_TYPES: Readonly<Record<SelectableElement["type"], string>> = {
  person: "Person",
  softwaresystem: "SoftwareSystem",
  container: "Container",
  component: "Component",
  custom: "Custom",
};

const canonicalNames = (
  elements: readonly SelectableElement[],
): ReadonlyMap<string, SelectableElement> => {
  const byName = new Map(elements.map((e) => [e.name, e]));
  const path = (e: SelectableElement): string => {
    const parent = e.parent === undefined ? undefined : byName.get(e.parent);
    const own = e.label.replaceAll(/[./]/g, "");
    return parent ? `${path(parent)}.${own}` : own;
  };
  return new Map(
    elements.map((e) => [`${CANONICAL_TYPES[e.type]}://${path(e)}`, e]),
  );
};

/** `Container://Shop.API` → the element with that canonical name. */
export const byCanonicalName = (
  name: string,
  elements: readonly SelectableElement[],
): SelectableElement | undefined => canonicalNames(elements).get(name);

/** `Relationship://Person://User -> SoftwareSystem://Shop (Buys)`. */
export const relationsByCanonicalName = (
  name: string,
  elements: readonly SelectableElement[],
  relations: readonly SelectableRelation[],
): SelectableRelation[] => {
  const canonical = new Map(
    [...canonicalNames(elements)].map(([full, e]) => [e.name, full]),
  );
  return relations.filter(({ from, relation }) => {
    const ends = `${canonical.get(from)} -> ${canonical.get(relation.to)}`;
    const suffix = relation.description ? ` (${relation.description})` : "";
    return `Relationship://${ends}${suffix}` === name;
  });
};

const tagList = (text: string): string[] =>
  text.split(",").map((tag) => tag.trim());

const hasTags = (
  item: { readonly tags: readonly string[] },
  implied: readonly string[],
  wanted: readonly string[],
): boolean =>
  wanted.every((tag) => item.tags.includes(tag) || implied.includes(tag));

/** `prefix` cut off `text`, ignoring case; `undefined` when not there. */
const after = (text: string, prefix: string): string | undefined =>
  text.toLowerCase().startsWith(prefix.toLowerCase())
    ? text.slice(prefix.length).trim()
    : undefined;

const PROPERTY_RE = /^(element|relationship)\.properties\[([^\]]*)\]==(.*)$/iu;

const isExpression = (text: string): boolean =>
  /^(?:element|relationship)(?:\.\w+(?:\[[^\]]*\])?)?[!=]=/iu.test(text) ||
  text.includes(ARROW);

class Evaluator {
  constructor(private readonly scope: SelectorScope) {}

  evaluate(expression: string): Selection {
    const either = expression.split(" || ").map((part) => part.trim());
    if (either.length > 1) {
      const parts = either.map((part) => this.evaluate(part));
      return {
        elements: new Set(parts.flatMap((p) => [...p.elements])),
        relations: new Set(parts.flatMap((p) => [...p.relations])),
      };
    }
    const both = expression.split(" && ").map((part) => part.trim());
    if (both.length > 1) {
      const [first, ...rest] = both.map((part) => this.evaluate(part));
      return {
        elements: new Set(
          [...first.elements].filter((e) =>
            rest.every((p) => p.elements.has(e)),
          ),
        ),
        relations: new Set(
          [...first.relations].filter((r) =>
            rest.every((p) => p.relations.has(r)),
          ),
        ),
      };
    }
    return this.single(expression);
  }

  private elements(keep: (element: SelectableElement) => boolean): Selection {
    return {
      elements: new Set(this.scope.elements.filter((e) => keep(e))),
      relations: new Set(),
    };
  }

  private relations(keep: (item: SelectableRelation) => boolean): Selection {
    return {
      elements: new Set(),
      relations: new Set(this.scope.relations.filter((r) => keep(r))),
    };
  }

  private single(expression: string): Selection {
    // In the order of the reference: an arrow counts before `element.tag==`.
    return (
      this.whole(expression) ??
      this.arrow(expression) ??
      this.elementAttribute(expression) ??
      this.relationAttribute(expression) ??
      this.identifier(expression)
    );
  }

  private elementAttribute(expression: string): Selection | undefined {
    const parent = after(expression, "element.parent==");
    if (parent !== undefined) {
      const name = this.scope.resolve(parent);
      if (name === undefined) throw notFound(parent);
      return this.elements((e) => e.parent === name);
    }
    const type = after(expression, "element.type==")?.toLowerCase();
    if (type !== undefined) return this.elements((e) => e.type === type);
    const tags = after(expression, "element.tag==");
    if (tags !== undefined) {
      return this.elements((e) =>
        hasTags(e, DEFAULT_TAGS[e.type], tagList(tags)),
      );
    }
    const notTags = after(expression, "element.tag!=");
    if (notTags !== undefined) {
      return this.elements(
        (e) => !hasTags(e, DEFAULT_TAGS[e.type], tagList(notTags)),
      );
    }
    // Only containers and components have a technology.
    const technical = (e: SelectableElement): boolean =>
      e.type === "container" || e.type === "component";
    const technology = after(expression, "element.technology==");
    if (technology !== undefined) {
      return this.elements(
        (e) => technical(e) && (e.technology ?? "") === technology,
      );
    }
    const notTechnology = after(expression, "element.technology!=");
    if (notTechnology !== undefined) {
      return this.elements(
        (e) => technical(e) && (e.technology ?? "") !== notTechnology,
      );
    }
    const group = after(expression, "element.group==");
    if (group !== undefined) {
      return this.elements((e) => e.properties?.group === group);
    }
    return this.property(expression);
  }

  private property(expression: string): Selection | undefined {
    const match = PROPERTY_RE.exec(expression);
    if (!match) return undefined;
    const [, target, name, value] = match;
    return target.toLowerCase() === "element"
      ? this.elements((e) => e.properties?.[name] === value)
      : this.relations((r) => r.relation.properties?.[name] === value);
  }

  private relationAttribute(expression: string): Selection | undefined {
    const tags = after(expression, "relationship.tag==");
    const implied = ["Relationship"];
    if (tags !== undefined) {
      return this.relations((r) => hasTags(r.relation, implied, tagList(tags)));
    }
    const notTags = after(expression, "relationship.tag!=");
    if (notTags !== undefined) {
      return this.relations(
        (r) => !hasTags(r.relation, implied, tagList(notTags)),
      );
    }
    const source = after(expression, "relationship.source==");
    if (source !== undefined) {
      const names = this.endpoint(source);
      return this.relations((r) => names.has(r.from));
    }
    const destination = after(expression, "relationship.destination==");
    if (destination !== undefined) {
      const names = this.endpoint(destination);
      return this.relations((r) => names.has(r.relation.to));
    }
    return undefined;
  }

  /** `element==…`, `element!=…`, `relationship==…`. */
  private whole(expression: string): Selection | undefined {
    if (expression === "*") return this.relations(() => true);
    const not = after(expression, "element!=");
    if (not !== undefined) {
      const excluded = this.evaluate(not).elements;
      return this.elements((e) => !excluded.has(e));
    }
    const element = after(expression, "element==");
    if (element !== undefined) return this.evaluate(element);
    const relationship = after(expression, "relationship==");
    if (relationship === undefined) return undefined;
    return this.evaluate(relationship);
  }

  private endpoint(text: string): ReadonlySet<string> {
    const { elements } = isExpression(text)
      ? this.evaluate(text)
      : this.identifier(text);
    return new Set([...elements].map((e) => e.name));
  }

  /** `a->b`, `*->b` select relations; `->a`, `a->`, `->a->` select the
   *  element with what is coupled to it. */
  private arrow(expression: string): Selection | undefined {
    if (!expression.includes(ARROW)) return undefined;
    const incoming = expression.startsWith(ARROW);
    const outgoing = expression.endsWith(ARROW);
    if (!incoming && !outgoing) {
      const [from, to] = expression.split(ARROW).map((part) => part.trim());
      const sources = from === "*" ? undefined : this.endpoint(from);
      const targets = to === "*" ? undefined : this.endpoint(to);
      return this.relations(
        (r) =>
          (sources?.has(r.from) ?? true) &&
          (targets?.has(r.relation.to) ?? true),
      );
    }
    const start = incoming ? ARROW.length : 0;
    const end = expression.length - (outgoing ? ARROW.length : 0);
    const center = this.endpoint(expression.slice(start, end).trim());
    const names = new Set(center);
    const parents = new Map(this.scope.elements.map((e) => [e.name, e.parent]));
    for (const item of this.scope.relations) {
      for (const [from, to] of this.connected(item, parents)) {
        if (incoming && center.has(to)) names.add(from);
        if (outgoing && center.has(from)) names.add(to);
      }
    }
    return this.elements((e) => names.has(e.name));
  }

  /** The ends of a relation and of those it implies: every pair of the ends
   *  and their parents, unless one is inside the other. */
  private connected(
    { from, relation }: SelectableRelation,
    parents: ReadonlyMap<string, string | undefined>,
  ): [string, string][] {
    if (!this.scope.implies(relation)) return [[from, relation.to]];
    const pathOf = (name: string): string[] => {
      const path: string[] = [];
      let at: string | undefined = name;
      while (at !== undefined && !path.includes(at)) {
        path.push(at);
        at = parents.get(at);
      }
      return path;
    };
    const sources = pathOf(from);
    const targets = pathOf(relation.to);
    const implied = sources
      .filter((source) => !targets.includes(source))
      .flatMap((source) =>
        targets
          .filter((target) => !sources.includes(target))
          .map((target): [string, string] => [source, target]),
      );
    return [[from, relation.to], ...implied];
  }

  private identifier(ref: string): Selection {
    const members = this.scope.group(ref);
    if (members) return this.elements((e) => members.includes(e.name));
    const relations = this.scope.relation(ref);
    if (relations.length > 0) {
      return { elements: new Set(), relations: new Set(relations) };
    }
    const name = this.scope.resolve(ref);
    const selection = this.elements((e) => e.name === name);
    if (selection.elements.size === 0) throw notFound(ref);
    return selection;
  }
}

const notFound = (ref: string): SelectorError =>
  new SelectorError(`"${ref}" is not declared before it`);

/** @throws {SelectorError} when the expression names something unknown. */
export const select = (expression: string, scope: SelectorScope): Selection =>
  new Evaluator(scope).evaluate(expression);
