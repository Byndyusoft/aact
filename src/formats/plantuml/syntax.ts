import type { Element } from "../../model";
import { offsetsOutsideQuotes, textEdit } from "../_shared/textEdit";
import type { FormatSyntax, RelationState, TextEdit } from "../types";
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

/**
 * A named argument (`$tags="x"`, `$techn = "y"`). A bare `$CONST` — a
 * preprocessor variable passed positionally — is not one.
 */
const isNamedArg = (arg: MacroArg): boolean => /^\$\w+\s*=(?!=)/.test(arg.text);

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

  const named = args.find((a) => isNamedArg(a) && /^\$tags\s*=/i.test(a.text));
  if (named) return extend(named, named.start + named.text.indexOf("=") + 1);

  const tagsIndex =
    text.startsWith("Person") || text.startsWith("System") ? 4 : 5;
  const positional = args.filter((a) => !isNamedArg(a));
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

/**
 * The one-way, source-first form of a relation macro: `decl` is written
 * `from → to`, so a `_Back` variant (which swaps them) loses its `_Back`,
 * and a `BiRel` its reverse edge.
 */
const forwardMacro = (macro: string): string =>
  macro.replace(/^BiRel/, "Rel").replace("_Back", "");

const restyleRelation = (decl: string, original: string): string => {
  const macro = /^\s*([A-Za-z_]\w*)\s*\(/.exec(original)?.[1];
  if (!macro || !SAME_LAYOUT_REL.test(macro) || !decl.startsWith("Rel("))
    return decl;
  return forwardMacro(macro) + decl.slice("Rel".length);
};

/** Every relation macro: `Rel*`, `BiRel*`, `RelIndex*`. */
const RELATION_MACRO = /^(?:BiRel|RelIndex|Rel)(?:_\w+)?$/;

const sameTags = (
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean => (a ?? []).join("\u0000") === (b ?? []).join("\u0000");

interface Splice {
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/** Apply non-overlapping splices to `text`. */
const splice = (text: string, edits: readonly Splice[]): string => {
  let out = text;
  for (const e of edits.toSorted((a, b) => b.start - a.start)) {
    out = out.slice(0, e.start) + e.content + out.slice(e.end);
  }
  return out;
};

/**
 * The splice that sets a relation's technology: the named `$techn=`
 * argument if there is one, else positional slot `slotIndex`. `null` when
 * there is nowhere to put it.
 */
const technologySplice = (
  args: readonly MacroArg[],
  positional: readonly MacroArg[],
  slotIndex: number,
  technology: string | undefined,
): Splice | null => {
  const previous = (arg: MacroArg): MacroArg => args[args.indexOf(arg) - 1];
  const named = args.find((a) => isNamedArg(a) && /^\$techn\s*=/i.test(a.text));
  if (named) {
    return technology === undefined
      ? { start: previous(named).end, end: named.end, content: "" }
      : {
          start: named.start,
          end: named.end,
          content: `$techn=${quotePlantumlText(technology)}`,
        };
  }
  const slot = positional.at(slotIndex);
  if (slot) {
    if (technology !== undefined)
      return {
        start: slot.start,
        end: slot.end,
        content: quotePlantumlText(technology),
      };
    return slot === positional.at(-1)
      ? { start: previous(slot).end, end: slot.end, content: "" }
      : { start: slot.start, end: slot.end, content: '""' };
  }
  // No slot yet: technology goes right after the label.
  const label = positional.at(slotIndex - 1);
  if (!label || positional.length !== slotIndex) return null;
  return {
    start: label.end,
    end: label.end,
    content: `, ${quotePlantumlText(technology ?? "")}`,
  };
};

/**
 * Edit only the arguments that change. The argument layout is the one the
 * loader reads: `[index,] from, to, label, techn, …` with `_Back` swapping
 * the two endpoints, `$techn=` overriding the positional slot.
 */
const rewriteRelation = (
  original: string,
  before: RelationState,
  after: RelationState & { readonly keepBidirectional?: boolean },
): string | undefined => {
  const head = /^(\s*)([A-Za-z_]\w*)(\s*\()/.exec(original);
  if (!head || !RELATION_MACRO.test(head[2])) return undefined;
  if (!sameTags(before.tags, after.tags)) return undefined;
  const macro = head[2];
  const args = macroArgs(original);
  if (!args) return undefined;
  const positional = args.filter((a) => !isNamedArg(a));
  const base = macro.startsWith("RelIndex") ? 1 : 0;
  const back = macro.includes("_Back");
  const fromArg = positional.at(base + (back ? 1 : 0));
  const toArg = positional.at(base + (back ? 0 : 1));
  if (!fromArg || !toArg) return undefined;

  const edits: Splice[] = [];
  if (macro.startsWith("BiRel") && !after.keepBidirectional) {
    const at = head[1].length;
    edits.push({
      start: at,
      end: at + macro.length,
      content: forwardMacro(macro),
    });
  }
  if (after.from !== before.from)
    edits.push({ start: fromArg.start, end: fromArg.end, content: after.from });
  if (after.to !== before.to)
    edits.push({ start: toArg.start, end: toArg.end, content: after.to });

  if ((after.description ?? "") !== (before.description ?? "")) {
    const label = positional.at(base + 2);
    if (!label) return undefined;
    edits.push({
      start: label.start,
      end: label.end,
      content: quotePlantumlText(after.description ?? ""),
    });
  }

  const technology = after.technology || undefined;
  if (technology !== (before.technology || undefined)) {
    const edit = technologySplice(args, positional, base + 3, technology);
    if (!edit) return undefined;
    edits.push(edit);
  }
  return splice(original, edits);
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
    return `${opts?.bidirectional ? "BiRel" : "Rel"}(${parts.join(", ")})`;
  },
  addTags,
  restyleRelation,
  rewriteRelation,
};
