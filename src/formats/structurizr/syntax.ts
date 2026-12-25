import type { Element } from "../../model";
import { lineIndent, textEdit } from "../_shared/textEdit";
import type {
  FormatSyntax,
  RelationEnds,
  RelationState,
  TextEdit,
} from "../types";
import { expandedText } from "./parser";
import { quotedAndComments } from "./parser/comments";
import { escapeForQuotes, QUOTED } from "./parser/strings";

const quote = (value: string): string => `"${escapeForQuotes(value)}"`;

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

/** `/orders/{id}` is one word, so not every `{` opens a block. */
const BLOCK_START = /\{(?![^\s"{}]+\})/y;
const opensBlock = (text: string, offset: number): boolean => {
  BLOCK_START.lastIndex = offset;
  return BLOCK_START.test(text);
};

/** Offsets of the characters outside `"…"` and `"""` blocks. */
const offsetsOutsideQuotes = (text: string): number[] => {
  const out: number[] = [];
  let at = 0;
  const upTo = (end: number): void => {
    for (; at < end; at++) out.push(at);
  };
  for (const { start, end, isComment } of quotedAndComments(text)) {
    if (isComment) continue;
    upTo(start);
    at = end;
  }
  upTo(text.length);
  return out;
};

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
  const open = offsetsOutsideQuotes(text).find((i) => opensBlock(text, i));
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

interface Token {
  readonly kind: "string" | "arrow" | "equals" | "word";
  readonly start: number;
  readonly end: number;
}

const TOKENS: readonly (readonly [Token["kind"] | "space", RegExp])[] = [
  ["space", /(?:\s|\\\r?\n)+/y],
  ["string", new RegExp(QUOTED, "y")],
  // An arrow may name an archetype, `--https->`.
  ["arrow", /(?:--[\w.-]+)?->/y],
  ["equals", /=/y],
  ["word", /(?!")(?:\$\{[^\s{}]*\}|(?!->)[^\s{}=])+/y],
];

/** Tokens of a relationship's head line — up to its `{` block, if any. */
const headTokens = (text: string): Token[] | undefined => {
  const tokens: Token[] = [];
  let start = 0;
  while (start < text.length && !opensBlock(text, start)) {
    let end: number | undefined;
    for (const [kind, pattern] of TOKENS) {
      pattern.lastIndex = start;
      if (!pattern.test(text)) continue;
      end = pattern.lastIndex;
      if (kind !== "space") tokens.push({ kind, start, end });
      break;
    }
    if (end === undefined) return undefined;
    start = end;
  }
  return tokens;
};

const sameTags = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => (a ?? []).join("\u0000") === (b ?? []).join("\u0000");

/**
 * The new `"description" "technology" "tags"` tail — `undefined` keeps a
 * slot as written, a gap before a later slot is filled with `""`.
 */
const stringsTail = (
  raw: readonly (string | undefined)[],
  before: RelationState,
  after: RelationState,
): string | undefined => {
  const descriptionChanged =
    (after.description ?? "") !== (before.description ?? "");
  const technology = after.technology || undefined;
  const technologyChanged = technology !== (before.technology || undefined);
  if (!descriptionChanged && !technologyChanged) return undefined;
  const slots = [...raw];
  if (descriptionChanged) slots[0] = quote(after.description ?? "");
  if (technologyChanged)
    slots[1] = technology === undefined ? undefined : quote(technology);
  while (slots.length > 0 && slots.at(-1) === undefined) slots.pop();
  // A lone empty description says nothing.
  if (slots.length === 1 && slots[0] === '""') slots.pop();
  return slots.map((slot) => ` ${slot ?? '""'}`).join("");
};

/**
 * Edit a relationship statement in place: the source / destination
 * identifiers and the description / technology strings that change. An
 * identifier (`r1 = …`), the tags string and a `{ … }` block are kept.
 */
const rewriteRelation = (
  original: string,
  before: RelationState,
  after: RelationState,
): string | undefined => {
  if (!sameTags(before.tags, after.tags)) return undefined;
  const tokens = headTokens(original);
  if (!tokens) return undefined;
  const arrow = tokens.findIndex((t) => t.kind === "arrow");
  if (arrow === -1) return undefined;
  const source = tokens.at(arrow - 1);
  const explicitSource =
    arrow > 0 && source?.kind === "word" ? source : undefined;
  const dest = tokens.at(arrow + 1);
  if (dest?.kind !== "word" && dest?.kind !== "string") return undefined;
  const strings = tokens.slice(arrow + 2);
  if (strings.some((t) => t.kind !== "string") || strings.length > 3)
    return undefined;

  const edits: { start: number; end: number; content: string }[] = [];
  const tail = stringsTail(
    [0, 1, 2].map((i) => {
      const t = strings.at(i);
      return t && original.slice(t.start, t.end);
    }),
    before,
    after,
  );
  if (tail !== undefined)
    edits.push({
      start: dest.end,
      end: strings.at(-1)?.end ?? dest.end,
      content: tail,
    });
  if (after.to !== before.to)
    edits.push({ start: dest.start, end: dest.end, content: after.to });
  if (after.from !== before.from) {
    const at = explicitSource ?? {
      start: tokens[arrow].start,
      end: tokens[arrow].start,
    };
    edits.push({
      start: at.start,
      end: at.end,
      content: explicitSource ? after.from : `${after.from} `,
    });
  }

  let text = original;
  for (const e of edits.toSorted((a, b) => b.start - a.start)) {
    text = text.slice(0, e.start) + e.content + text.slice(e.end);
  }
  return text;
};

/** `db = container …` can be referred to, `container …` can't. */
const canReference = (
  element: Pick<Element, "sourceLocation">,
  source: string,
): boolean => {
  const loc = element.sourceLocation;
  if (!loc) return true;
  const head = source.slice(loc.start.offset, loc.end.offset);
  return !/^\s*[\w.-]+\s+(?:[^\s={]|\{[^\s"{}]+\})/.test(head);
};

/** Comments blanked out, strings kept; every offset stays where it was. */
const withoutComments = (source: string): string => {
  let text = "";
  let at = 0;
  for (const { start, end, isComment } of quotedAndComments(source)) {
    if (!isComment) continue;
    text += source.slice(at, start);
    text += source.slice(start, end).replaceAll(/[^\n]/g, " ");
    at = end;
  }
  return text + source.slice(at);
};

/** Steps of `dynamic` views. Views are not part of the Model, so they are
 *  read from the text. */
const relationsInViews: FormatSyntax["relationsInViews"] = (source) => {
  const text = withoutComments(expandedText(source));
  const outside = new Set(offsetsOutsideQuotes(text));
  const found: RelationEnds[] = [];
  for (const header of text.matchAll(/^[ \t]*"?dynamic"?[ \t]+(?!=|->)/gim)) {
    let depth = 0;
    let end = header.index;
    let open = end;
    for (; end < text.length; end++) {
      if (!outside.has(end)) continue;
      if (text[end] === "{" && depth++ === 0) open = end;
      if (text[end] === "}" && --depth <= 0) break;
    }
    const body = text.slice(open, end);
    for (const step of body.matchAll(
      /(?:^|[\s{])"?([\w.-]+)"?[ \t]+->[ \t]+"?([\w.-]+)/g,
    )) {
      if (outside.has(open + step.index + step[0].indexOf("->"))) {
        found.push({ from: step[1], to: step[2] });
      }
    }
  }
  return [...found, ...relationsRemoved(text), ...relationsSelected(text)];
};

/** `id = keyword of`, a string, a brace or a line end. */
const DEPLOYMENT_TOKEN = new RegExp(
  [
    /(?<![\w.-])([\w.-]+)[ \t]*=[ \t]*([\w-]+)(?:[ \t]+"?([\w.-]+))?/,
    QUOTED,
    /[{}\n]/,
  ]
    .map(({ source }) => source)
    .join("|"),
  "g",
);

/** Elements by the path of their instance in a deployment,
 *  `live.node.web = containerInstance shop.api`. */
const instancesIn = (text: string): { path: string; of: string }[] => {
  const found: { path: string; of: string }[] = [];
  const blocks: string[] = [];
  let named = "";
  for (const [token, id, keyword, of] of text.matchAll(DEPLOYMENT_TOKEN)) {
    if (token === "{") blocks.push(named);
    if (token === "}") blocks.pop();
    if (token === "\n" || token === "{") named = "";
    if (!id) continue;
    named = id.toLowerCase();
    if (
      of &&
      /^(?:(?:container|softwareSystem)Instance|instanceOf)$/i.test(keyword)
    ) {
      found.push({ path: [...blocks.filter(Boolean), named].join("."), of });
    }
  }
  return found;
};

/** `web -/> db` in a deployment: takes away a relation that has to exist. */
const relationsRemoved = (text: string): RelationEnds[] => {
  const removed = [
    ...text.matchAll(/(?<![\w.-])([\w.-]+)"?[ \t]+-\/>[ \t]+"?([\w.-]+)/g),
  ];
  if (removed.length === 0) return [];
  const instances = instancesIn(text);
  const elementsOf = (end: string): readonly string[] => {
    const name = end.toLowerCase();
    const found = instances.filter(
      ({ path }) => path === name || path.endsWith(`.${name}`),
    );
    return found.length > 0 ? found.map(({ of }) => of) : [end];
  };
  return removed.flatMap(([, from, to]) =>
    elementsOf(from).flatMap((f) =>
      elementsOf(to).map((t) => ({ from: f, to: t })),
    ),
  );
};

/** `!relationships "web -> db" { … }` selects what has to exist as well.
 *  The loader reports the relations it picks; this is for one that only
 *  nested elements imply. */
const relationsSelected = (text: string): RelationEnds[] =>
  [...text.matchAll(/!relationships?\b([^\n{]*)/gi)].flatMap(([, selector]) =>
    selector.split(/\|\||&&/).flatMap((part) => {
      const ends =
        /^[\s"]*(?:relationship==)?([\w.*-]+?)\s*->\s*([\w.*-]+)[\s"]*$/i.exec(
          part,
        );
      return ends ? [{ from: ends[1], to: ends[2] }] : [];
    }),
  );

const relationIdentifier = (original: string): string | undefined =>
  /^\s*([\w.-]+)\s*=(?!=)/.exec(original)?.[1];

/** Only these read a string for names: `exclude "r1"`. */
const TAKES_EXPRESSION_RE = /^\s*"?(?:include|exclude|!\w+)\b/i;

/** A string that is one word may be a quoted name. */
const withoutProse = (line: string): string =>
  TAKES_EXPRESSION_RE.test(line)
    ? line
    : line.replaceAll(new RegExp(QUOTED, "g"), (text) =>
        /^"[\w.-]+"$/.test(text) ? text : '""',
      );

const withoutTexts = (source: string): string =>
  withoutComments(expandedText(source))
    .split("\n")
    .map(withoutProse)
    .join("\n");

const identifiersDeclared = (source: string): ReadonlySet<string> =>
  new Set(
    [...withoutTexts(source).matchAll(/(?<![\w.-])([\w.-]+)[ \t]*=(?!=)/g)].map(
      ([, name]) => name.toLowerCase(),
    ),
  );

const identifiersUsed = (source: string): ReadonlySet<string> => {
  const used = new Set<string>();
  const text = withoutTexts(source);
  for (const [word] of text.matchAll(
    /(?<![\w.-])[\w.-]+(?![\w.-]|[ \t]*=(?!=))/g,
  )) {
    const name = word.toLowerCase();
    used.add(name);
    // Hierarchical: `shop.r1`.
    used.add(name.slice(name.lastIndexOf(".") + 1));
  }
  return used;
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
    if (opts?.bidirectional) {
      const one = { ...opts, bidirectional: false };
      const reverse = { source: to, destination: from };
      return [
        structurizrDslSyntax.relationDecl(from, to, one),
        structurizrDslSyntax.relationDecl(
          reverse.source,
          reverse.destination,
          one,
        ),
      ].join("\n");
    }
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
  rewriteRelation,
  canReference,
  relationsInViews,
  impliesParentRelations: true,
  relationIdentifier,
  identifiersUsed,
  identifiersDeclared,
};
