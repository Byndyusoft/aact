import type { Element } from "../../model";
import { offsetsOutsideQuotes, textEdit } from "../_shared/textEdit";
import type { FormatSyntax, TextEdit } from "../types";
import { quotePlantumlArg, quotePlantumlText } from "./strings";

/** Person / System macros have no technology slot: `(alias, label, descr, …)`. */
const isContextKind = (kind: Element["kind"]): boolean =>
  kind === "Person" || kind === "System";

/** C4-PUML macro for a kind: `ComponentDb` + external → `ComponentDb_Ext`. */
const macroFor = (element: Element): string =>
  element.external ? `${element.kind}_Ext` : element.kind;

interface MacroArg {
  /** Offsets of the argument text, relative to the macro text. */
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Top-level arguments of a `Macro(a, b, $k=v)` call, with their offsets. */
const macroArgs = (text: string): MacroArg[] | undefined => {
  const open = text.indexOf("(");
  if (open === -1 || !text.endsWith(")")) return undefined;
  const args: MacroArg[] = [];
  let depth = 0;
  let argStart = open + 1;
  for (const i of offsetsOutsideQuotes(text, true)) {
    if (i <= open) continue;
    const ch = text[i];
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if ((ch === "," && depth === 0) || i === text.length - 1) {
      const raw = text.slice(argStart, i);
      const lead = raw.length - raw.trimStart().length;
      const trimmed = raw.trim();
      args.push({
        start: argStart + lead,
        end: argStart + lead + trimmed.length,
        text: trimmed,
      });
      argStart = i + 1;
    }
  }
  return args;
};

/** `"a+b"` → `a+b`; `undefined` for an unquoted value (a constant etc.). */
const unquote = (value: string): string | undefined => {
  if (value === "") return "";
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"'))
    return undefined;
  return JSON.parse(value) as string;
};

const addTags = (
  element: Element,
  tags: readonly string[],
  source: string,
): readonly TextEdit[] | undefined => {
  const loc = element.sourceLocation;
  if (!loc) return undefined;
  const text = source.slice(loc.start.offset, loc.end.offset);
  const args = macroArgs(text);
  if (!args) return undefined;
  const at = (start: number, end: number, content: string): TextEdit[] => [
    textEdit(
      loc.file,
      source,
      loc.start.offset + start,
      loc.start.offset + end,
      content,
    ),
  ];

  const extend = (
    arg: MacroArg,
    valueStart: number,
  ): TextEdit[] | undefined => {
    const existing = unquote(text.slice(valueStart, arg.end).trim());
    if (existing === undefined) return undefined;
    const value = [existing, ...tags].filter(Boolean).join("+");
    return at(valueStart, arg.end, quotePlantumlArg(value));
  };

  const named = args.find((a) => /^\$tags\s*=/i.test(a.text));
  if (named) return extend(named, named.start + named.text.indexOf("=") + 1);

  const tagsIndex =
    text.startsWith("Person") || text.startsWith("System") ? 4 : 5;
  const positional = args.filter((a) => !a.text.startsWith("$"));
  const slot = positional[tagsIndex];
  if (slot) return extend(slot, slot.start);

  const close = text.length - 1;
  return at(close, close, `, $tags=${quotePlantumlArg(tags.join("+"))}`);
};

/**
 * Relation macros that share `Rel`'s argument layout `(from, to, label, …)`:
 * the direction / layout variants and their bidirectional twins. `RelIndex`
 * (dynamic views) takes an index first, so it isn't one of them.
 */
const SAME_LAYOUT_REL = /^(?:Bi)?Rel(?:_\w+)?$/;

const restyleRelation = (decl: string, original: string): string => {
  const macro = /^\s*([A-Za-z_]\w*)\s*\(/.exec(original)?.[1];
  if (!macro || !SAME_LAYOUT_REL.test(macro) || !decl.startsWith("Rel("))
    return decl;
  return macro + decl.slice("Rel".length);
};

export const plantumlSyntax: FormatSyntax = {
  containerDecl: (element) => {
    const parts = [element.name, quotePlantumlText(element.label)];
    const context = isContextKind(element.kind);
    if (!context) {
      if (element.technology) parts.push(quotePlantumlText(element.technology));
      else if (element.description) parts.push('""');
    }
    if (element.description) parts.push(quotePlantumlText(element.description));

    if (element.sprite)
      parts.push(`$sprite=${quotePlantumlArg(element.sprite)}`);
    if (element.tags.length > 0)
      parts.push(`$tags=${quotePlantumlText(element.tags.join("+"))}`);
    if (element.link) parts.push(`$link=${quotePlantumlArg(element.link)}`);
    if (context && element.technology)
      parts.push(`$type=${quotePlantumlText(element.technology)}`);
    return `${macroFor(element)}(${parts.join(", ")})`;
  },
  // C4-PUML stdlib Rel signature: Rel(from, to, label, ?techn, ?descr,
  // ?sprite, ?tags, ?link). We emit position 3 (label) from
  // `description` and position 4 (techn) from `technology` — so when
  // a rule rewires `a → b` and preserves both, neither slot gets
  // clobbered. Tags ride on the named `$tags=` argument so positional
  // ordering downstream of position 4 stays flexible.
  relationDecl: (from, to, opts) => {
    const description = opts?.description ?? "";
    const technology = opts?.technology;
    const parts: string[] = [from, to, quotePlantumlText(description)];
    if (technology) parts.push(quotePlantumlText(technology));
    if (opts?.tags && opts.tags.length > 0)
      parts.push(`$tags=${quotePlantumlText([opts.tags].flat().join("+"))}`);
    return `Rel(${parts.join(", ")})`;
  },
  addTags,
  restyleRelation,
};
