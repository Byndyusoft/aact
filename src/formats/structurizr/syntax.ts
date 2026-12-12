import type { Element } from "../../model";
import {
  lineIndent,
  offsetsOutsideQuotes,
  textEdit,
} from "../_shared/textEdit";
import type { FormatSyntax, TextEdit } from "../types";

const quote = (value: string): string => {
  const escaped = value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', String.raw`\"`);
  return ['"', escaped, '"'].join("");
};

/**
 * The identifier to declare. Under `!identifiers hierarchical` the model
 * name is the dotted path (`shop.ordersRepo`); a declaration inside the
 * `shop` block must use only the last segment, or the loader registers
 * it as `shop.shop.ordersRepo`. Flat identifiers never contain a dot.
 */
const localIdentifier = (name: string): string =>
  name.slice(name.lastIndexOf(".") + 1);

const keywordFor = (kind: Element["kind"]): string => {
  switch (kind) {
    case "Person": {
      return "person";
    }
    case "System": {
      return "softwareSystem";
    }
    case "Component":
    case "ComponentDb":
    case "ComponentQueue": {
      return "component";
    }
    default: {
      return "container";
    }
  }
};

const bodyLines = (element: Element): readonly string[] => [
  ...(element.description
    ? [`    description ${quote(element.description)}`]
    : []),
  ...(element.technology
    ? [`    technology ${quote(element.technology)}`]
    : []),
  ...(element.tags.length > 0
    ? [`    tags ${quote(element.tags.join(","))}`]
    : []),
  ...(element.link ? [`    url ${quote(element.link)}`] : []),
  ...(element.properties
    ? [
        "    properties {",
        ...Object.entries(element.properties).map(
          ([key, value]) => `        ${quote(key)} ${quote(value)}`,
        ),
        "    }",
      ]
    : []),
];

/**
 * `tags` statements are additive in Structurizr DSL, so tagging an
 * existing element is one new `tags "…"` line at the top of its block —
 * or a new block when the declaration has none. Nothing else in the
 * declaration is rewritten.
 */
const addTags = (
  element: Element,
  tags: readonly string[],
  source: string,
): readonly TextEdit[] | undefined => {
  const loc = element.sourceLocation;
  if (!loc) return undefined;
  const text = source.slice(loc.start.offset, loc.end.offset);
  const indent = lineIndent(source, loc.start.offset);
  const statement = `tags ${quote(tags.join(","))}`;
  const open = offsetsOutsideQuotes(text, true).find((i) => text[i] === "{");
  if (open !== undefined) {
    // Match the indentation of the block's first statement, if any.
    const next = /^[ \t]*\r?\n(?:[ \t]*\r?\n)*([ \t]*)[^\s}]/.exec(
      text.slice(open + 1),
    );
    const bodyIndent = next ? next[1] : `${indent}    `;
    const at = loc.start.offset + open + 1;
    return [textEdit(loc.file, source, at, at, `\n${bodyIndent}${statement}`)];
  }
  const line = `${indent}    ${statement}`;
  return [
    textEdit(
      loc.file,
      source,
      loc.end.offset,
      loc.end.offset,
      ` {\n${line}\n${indent}}`,
    ),
  ];
};

/**
 * A relationship nested in its source's block may omit the source
 * (`-> target`). Keep that form when the rewired relation still starts at
 * the same element; an explicit source is valid there too, but the
 * shorthand is what the author wrote.
 */
const restyleRelation = (
  decl: string,
  original: string,
  sameSource: boolean,
): string => {
  if (!sameSource || !original.trimStart().startsWith("->")) return decl;
  const arrow = decl.indexOf(" -> ");
  return arrow === -1 ? decl : decl.slice(arrow + 1);
};

export const structurizrDslSyntax: FormatSyntax = {
  containerDecl: (element) => {
    const lines = bodyLines(element);
    const head = `${localIdentifier(element.name)} = ${keywordFor(element.kind)} ${quote(element.label)}`;
    if (lines.length === 0) return head;
    return `${head} {\n${lines.join("\n")}\n}`;
  },
  // Structurizr DSL relationship: `from -> to "description" "technology"`,
  // with an optional `{ tags "..." }` block for tag overrides. Both
  // slot strings are positional and quote-wrapped; an empty
  // description survives the round-trip as `""`. References use the
  // full model name, which resolves from any scope (dotted paths
  // included under `!identifiers hierarchical`).
  relationDecl: (from, to, opts) => {
    const description = opts?.description;
    const technology = opts?.technology;
    const parts = [`${from} -> ${to}`];
    if (description !== undefined || technology) {
      parts.push(quote(description ?? ""));
    }
    if (technology) parts.push(quote(technology));
    const head = parts.join(" ");
    if (opts?.tags && opts.tags.length > 0) {
      return `${head} {\n    tags ${quote([opts.tags].flat().join(","))}\n}`;
    }
    return head;
  },
  addTags,
  restyleRelation,
};
