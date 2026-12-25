import type { Element } from "../../model";
import { c4MacroName } from "../_shared/c4Mapping";
import { textEdit } from "../_shared/textEdit";
import type { FormatSyntax, RelationState, TextEdit } from "../types";
import { skipQuoted } from "./parser/preParse";
import { escapeQuoted, quotePlantumlArg, quotePlantumlText } from "./strings";

/** Person / System macros have no technology slot: `(alias, label, descr, …)`. */
export const isContextKind = (kind: Element["kind"]): boolean =>
  kind === "Person" || kind === "System";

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
  let i = open + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipQuoted(text, i);
      continue;
    }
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
    i++;
  }
  return args;
};

/**
 * A named argument (`$tags="x"`, `$techn = "y"`). A bare `$CONST` — a
 * preprocessor variable passed positionally — is not one.
 */
const isNamedArg = (arg: MacroArg): boolean => /^\$\w+\s*=(?!=)/.test(arg.text);

/** The text between the quotes, as written: PlantUML has no fixed set of
 *  escapes to decode. `undefined` for an unquoted value (a constant etc.). */
const insideQuotes = (value: string): string | undefined => {
  if (value === "") return "";
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"'))
    return undefined;
  return value.slice(1, -1);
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
    const existing = insideQuotes(text.slice(valueStart, arg.end).trim());
    if (existing === undefined) return undefined;
    const added = escapeQuoted(tags.join("+"));
    const separator = existing === "" ? "" : "+";
    return at(valueStart, arg.end, `"${existing}${separator}${added}"`);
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

/** Finds an argument given by name or by position; for a named one, the
 *  range is that of its value. */
const argFinder = (
  args: readonly MacroArg[],
): ((name: string, index: number) => MacroArg | undefined) => {
  const positional = args.filter((a) => !isNamedArg(a));
  return (name, index) => {
    const named = args.find(
      (a) =>
        isNamedArg(a) &&
        a.text.slice(0, a.text.indexOf("=")).trim().toLowerCase() === name,
    );
    if (!named) return positional[index];
    const raw = named.text.slice(named.text.indexOf("=") + 1);
    const text = raw.trimStart();
    return { start: named.end - text.length, end: named.end, text };
  };
};

/** The splice that sets a relation's technology, `slotIndex` being its
 *  positional slot. */
const technologySplice = (
  args: readonly MacroArg[],
  slotIndex: number,
  technology: string | undefined,
): Splice => {
  const slot = argFinder(args)("$techn", slotIndex);
  if (slot) {
    const { start, end } = slot;
    if (technology !== undefined)
      return { start, end, content: quotePlantumlText(technology) };
    const at = args.findIndex((a) => a.end === end);
    const isLast = args.slice(at + 1).every((a) => isNamedArg(a));
    // Later positional arguments keep their places.
    return at > 0 && (isNamedArg(args[at]) || isLast)
      ? { start: args[at - 1].end, end, content: "" }
      : { start, end, content: '""' };
  }
  // No slot yet: technology goes right after the label.
  const positional = args.filter((a) => !isNamedArg(a));
  const isNext = positional.length === slotIndex;
  const at = isNext ? positional[slotIndex - 1].end : args.at(-1)!.end;
  const value = quotePlantumlText(technology ?? "");
  return {
    start: at,
    end: at,
    content: isNext ? `, ${value}` : `, $techn=${value}`,
  };
};

const OPPOSITE: Readonly<Record<string, string>> = {
  L: "R",
  R: "L",
  U: "D",
  D: "U",
  Left: "Right",
  Right: "Left",
  Up: "Down",
  Down: "Up",
};

/** `BiRel_L(db, web)` drawn from the other end: `BiRel_R(web, db)`. */
const turnedMacro = (macro: string): string =>
  macro.replace(/_(\w+)$/, (all, side: string) =>
    side in OPPOSITE ? `_${OPPOSITE[side]}` : all,
  );

/**
 * Edit only the arguments that change. The argument layout is the one the
 * loader reads: `[index,] from, to, label, techn, …` with `_Back` swapping
 * the two endpoints, a named argument (`$techn=`) overriding its slot.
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
  const find = argFinder(args);
  const base = macro.startsWith("RelIndex") ? 1 : 0;
  const first = find("$from", base);
  const second = find("$to", base + 1);
  if (!first || !second) return undefined;

  // A `BiRel` is two relations, and `before` may be the one read backwards.
  const isBoth = macro.startsWith("BiRel");
  const names = (arg: MacroArg, name: string): boolean =>
    arg.text.replaceAll(/["']/g, "") === name;
  const isTurned =
    isBoth &&
    !names(first, before.from) &&
    !names(second, before.to) &&
    (names(first, before.to) || names(second, before.from));
  const isOneWay = isBoth && !after.keepBidirectional;
  const back = macro.includes("_Back") || isTurned;

  const edits: Splice[] = [];
  const put = (arg: MacroArg, content: string): void => {
    edits.push({ start: arg.start, end: arg.end, content });
  };
  if (isOneWay) {
    const at = head[1].length;
    const forward = forwardMacro(macro);
    edits.push({
      start: at,
      end: at + macro.length,
      content: isTurned ? turnedMacro(forward) : forward,
    });
  }
  if (isTurned && isOneWay) {
    // An arrow has to start at its source.
    put(first, after.from);
    put(second, after.to);
  } else {
    const [fromArg, toArg] = back ? [second, first] : [first, second];
    if (after.from !== before.from) put(fromArg, after.from);
    if (after.to !== before.to) put(toArg, after.to);
  }

  if ((after.description ?? "") !== (before.description ?? "")) {
    const label = find("$label", base + 2);
    if (!label) return undefined;
    put(label, quotePlantumlText(after.description ?? ""));
  }

  const technology = after.technology || undefined;
  if (technology !== (before.technology || undefined)) {
    edits.push(technologySplice(args, base + 3, technology));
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
    return `${c4MacroName(element.kind, element.external)}(${parts.join(", ")})`;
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
