import { bindArguments, C4_HELPERS, C4_VALUE_FUNCTIONS } from "../macros";
import type { Macro, Node, Statement } from "./blocks";
import { BUILTINS, PURE_BUILTINS, TEXT_BUILTINS } from "./builtins";
import type { ExpressionCache, ExpressionHost } from "./expression";
import { evaluate } from "./expression";
import type { RawArg } from "./scan";
import {
  closingIndex,
  keywordArg,
  nameAt,
  skipSpace,
  splitArgs,
  stringEnd,
  unquote,
} from "./scan";
import type { Value } from "./values";
import {
  ExpressionSyntaxError,
  isJson,
  isTrue,
  item,
  member,
  NotComputable,
  stringify,
} from "./values";

/** Expansion ran past its budget (an endless `!while`, a macro bomb). */
export class ExpansionLimitError extends Error {}

const MAX_STEPS = 500_000;
const MAX_OUTPUT_CHARS = 64 * 1024 * 1024;
const MAX_CALL_DEPTH = 200;

/** Receives the expanded text in order. */
export interface Sink {
  /** Text copied from the source as is. */
  readonly copy: (text: string, at: number, generated: boolean) => void;
  /** Text standing in for the source range `[at, end)`. */
  readonly put: (
    text: string,
    at: number,
    end: number,
    generated: boolean,
  ) => void;
}

export interface RunOptions {
  readonly sink: Sink;
  /** C4 macros stay calls: the C4 parser reads them. */
  readonly isC4Macro: (name: string) => boolean;
  /** Targets of the `!include`s whose content is not in the source. */
  readonly includes: readonly string[];
  readonly note: (message: string, statement: Statement) => void;
  /** Called for every statement that is executed. */
  readonly reached: (statement: Statement) => void;
}

/** How the statements of a body ended. */
type Flow = "next" | "return" | "exit";

/** New text for the range `[from, to)` of a statement. */
interface Edit {
  readonly from: number;
  readonly to: number;
  readonly text: string;
}

interface Frame {
  readonly vars: Map<string, Value>;
  /** Value of the `!return` that ended the function. */
  result?: Value;
}

const collector = (): { sink: Sink; text: () => string } => {
  const parts: string[] = [];
  const push = (text: string): void => {
    parts.push(text);
  };
  return { sink: { copy: push, put: push }, text: () => parts.join("") };
};

const BARE_ARG_RE = /^[\p{L}_][\p{L}\p{N}_]*$/u;

/** An expanded value as a C4 macro argument the C4 parser reads back. */
const asC4Arg = (value: string, wasBare: boolean): string => {
  if (wasBare && (BARE_ARG_RE.test(value) || /^-?\d+$/u.test(value))) {
    return value;
  }
  const escaped = value
    .replaceAll(/\\.|"/gu, (part) => (part === '"' ? String.raw`\"` : part))
    .replaceAll(/\r?\n/gu, String.raw`\n`);
  return `"${escaped}"`;
};

/** Which file of the C4 library has a macro; any of them the others. */
const C4_FILES: readonly (readonly [macro: RegExp, file: RegExp])[] = [
  [/^Container/u, /C4_(?!Context)/u],
  [/^Component/u, /C4_(?:Component|Dynamic|Sequence)/u],
  [/^RelIndex/u, /C4_Dynamic/u],
  [/^(?:(?:Deployment_)?Node|\$getNode|\$breakNode)/u, /C4_Deployment/u],
  [/^\$(?:breakNew|breakWith|getParticipant)/u, /C4_Sequence/u],
  [/^\$(?:clearPersonRestore|getPerson)/u, /C4_/u],
  [/^/u, /C4/u],
];

/** Helpers of the C4 library that draw a relation or an element. */
const HELPER_PARAMS: Readonly<Partial<Record<string, readonly string[]>>> = {
  $getRel: "direction from to label techn descr sprite tags link".split(" "),
  $getElementLine:
    "shape elementType alias label techn descr sprite tags link".split(" "),
};

/** `values` are those of the last parameters. */
const callOf = (
  macro: string,
  params: readonly string[],
  values: readonly string[],
): string => {
  const names = params.slice(-values.length);
  const args = values.flatMap((value, i) => {
    if (value === "" && i > 1) return [];
    const isContext = /^(?:Person|System)/u.test(macro);
    const name = isContext && names[i] === "techn" ? "type" : names[i];
    return [`$${name}=${asC4Arg(value, false)}`];
  });
  return `${macro}(${args.join(", ")})`;
};

const relationMacro = (heads: string): string => {
  if (!heads.includes("<<")) return "Rel";
  return heads.includes(">>") ? "BiRel" : "Rel_Back";
};

/** `system_1C`, `external_container`: the word in the type of an element
 *  tells its kind. A type of the user's own is a tag as well. */
const elementMacro = (
  shape: string,
  type: string,
): { readonly macro: string; readonly tag?: string } | undefined => {
  const kind = /(?<![a-z])(?:person|system|container|component)(?![a-z])/iu
    .exec(type)?.[0]
    .toLowerCase();
  if (kind === undefined) return undefined;
  const isExternal = type.startsWith("external_");
  const stores: Partial<Record<string, string>> = {
    database: "Db",
    queue: "Queue",
  };
  const store = kind === "person" ? "" : (stores[shape] ?? "");
  const macro = `${kind[0].toUpperCase()}${kind.slice(1)}${store}${isExternal ? "_Ext" : ""}`;
  const isOwn = type !== (isExternal ? `external_${kind}` : kind);
  return isOwn ? { macro, tag: type } : { macro };
};

/** An include of the C4 library, whose functions are known by name. */
const C4_INCLUDE_RE =
  /(?:^|[/<"'])C4(?:_(?:Context|Container|Component|Deployment|Dynamic|Sequence))?(?:\.puml)?(?=[?#!>"'\s]|$)/u;

/** Whether a value is a declaration (`Rel(a, b)`) rather than part of one. */
const holdsCall = (value: string): boolean => /(?<=[\p{L}_]\w*)\(/u.test(value);

export class Preprocessor implements ExpressionHost {
  private readonly globals = new Map<string, Value>();
  /** `!define NAME text`: re-read where it is used. */
  private readonly constants = new Map<string, string>();
  private readonly expanding = new Set<string>();
  private readonly macros = new Map<string, Macro[]>();
  /** C4 macros defined in the source, i.e. by a local copy of the library. */
  private readonly c4Macros = new Set<string>();
  /** Why the last assignment to a variable failed. */
  private readonly failures = new Map<string, string>();
  private readonly frames: Frame[] = [];
  private readonly expressions: ExpressionCache = new Map();
  private steps = 0;
  private outputChars = 0;
  private depth = 0;
  private exited = false;
  /** Macros whose call could not be expanded and was left in the text. */
  readonly unexpanded = new Set<string>();

  constructor(private readonly options: RunOptions) {}

  run(nodes: readonly Node[]): void {
    this.execute(nodes, this.options.sink, false);
  }

  // ── Variables ─────────────────────────────────────────────────────

  lookup = (name: string): Value | undefined => {
    const value = this.frames.at(-1)?.vars.get(name) ?? this.globals.get(name);
    if (value !== undefined) return value;
    const constant = this.constants.get(name);
    if (constant === undefined || this.expanding.has(name)) return undefined;
    // `!define API Container(api, "API")` names itself in its own text.
    this.expanding.add(name);
    try {
      return this.nested(() => this.expandText(constant));
    } finally {
      this.expanding.delete(name);
    }
  };

  failure = (name: string): string | undefined => this.failures.get(name);

  private assign(name: string, value: Value, scope?: "global" | "local"): void {
    const local = this.frames.at(-1)?.vars;
    const target =
      scope === "global" ||
      !local ||
      (scope === undefined && !local.has(name) && this.globals.has(name))
        ? this.globals
        : local;
    target.set(name, value);
  }

  private exists(name: string): boolean {
    return (
      (this.frames.at(-1)?.vars.has(name) ?? false) ||
      this.globals.has(name) ||
      this.constants.has(name)
    );
  }

  private forget(name: string): void {
    this.frames.at(-1)?.vars.delete(name);
    this.globals.delete(name);
    this.constants.delete(name);
    this.macros.delete(name);
  }

  private evaluate(text: string): Value {
    return evaluate(text, this, this.expressions);
  }

  // ── Statements ────────────────────────────────────────────────────

  private step(chars = 0): void {
    this.outputChars += chars;
    if (++this.steps > MAX_STEPS || this.outputChars > MAX_OUTPUT_CHARS) {
      throw new ExpansionLimitError();
    }
  }

  /** `generated`: the statements run repeatedly, so one source range may
   *  stand for several elements. */
  private execute(
    nodes: readonly Node[],
    sink: Sink,
    generated: boolean,
  ): Flow {
    for (const node of nodes) {
      this.step();
      const flow = this.statement(node, sink, generated);
      if (this.exited) return "exit";
      if (flow !== "next") return flow;
    }
    return "next";
  }

  private statement(node: Node, sink: Sink, generated: boolean): Flow {
    switch (node.type) {
      case "text": {
        this.options.reached(node);
        this.expandLine(node, sink, generated);
        return "next";
      }
      case "opaque": {
        this.options.reached(node);
        sink.copy(node.text, node.at, generated);
        return "next";
      }
      case "assign": {
        this.runAssign(node);
        return "next";
      }
      case "constant": {
        this.constants.set(node.name, node.value);
        return "next";
      }
      case "undefine": {
        this.forget(node.name);
        return "next";
      }
      case "macro": {
        this.define(node.macro);
        return "next";
      }
      case "evaluate": {
        this.ignoreUncomputable(() => this.evaluate(node.value));
        return "next";
      }
      case "if": {
        const body = this.chooseBranch(node);
        return body ? this.execute(body, sink, generated) : "next";
      }
      case "while": {
        return this.runWhile(node, sink);
      }
      case "foreach": {
        return this.runForeach(node, sink);
      }
      case "return": {
        const frame = this.frames.at(-1);
        if (frame && node.value !== "")
          frame.result = this.evaluate(node.value);
        return "return";
      }
      case "exit": {
        this.exited = true;
        return "exit";
      }
    }
  }

  private ignoreUncomputable(run: () => void): void {
    try {
      run();
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
    }
  }

  private runAssign(node: Extract<Node, { type: "assign" }>): void {
    if (node.ifUnset && this.exists(node.name)) return;
    try {
      this.assign(node.name, this.evaluate(node.value), node.scope);
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      // Uses of the variable stay as written instead of an old value.
      this.forget(node.name);
      this.failures.set(node.name, error.message);
    }
  }

  private define(macro: Macro): void {
    if (this.options.isC4Macro(macro.name)) {
      this.c4Macros.add(macro.name);
      return;
    }
    const same = this.macros.get(macro.name) ?? [];
    this.macros.set(macro.name, [
      ...same.filter((m) => m.params.length !== macro.params.length),
      macro,
    ]);
  }

  private chooseBranch(
    node: Extract<Node, { type: "if" }>,
  ): readonly Node[] | undefined {
    for (const { condition, body } of node.branches) {
      if (condition === undefined) return body;
      try {
        if (isTrue(this.evaluate(condition))) return body;
      } catch (error) {
        if (!(error instanceof NotComputable)) throw error;
        this.options.note(
          `The condition \`${condition}\` was not evaluated (${error.message}) — its branch is linted, the other \`!else\` / \`!elseif\` branches were ignored.`,
          node.statement,
        );
        return body;
      }
    }
    return undefined;
  }

  private runWhile(node: Extract<Node, { type: "while" }>, sink: Sink): Flow {
    try {
      while (isTrue(this.evaluate(node.condition))) {
        this.step();
        const flow = this.execute(node.body, sink, true);
        if (flow !== "next") return flow;
      }
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      this.skipLoop(node, "while", error);
    }
    return "next";
  }

  private runForeach(
    node: Extract<Node, { type: "foreach" }>,
    sink: Sink,
  ): Flow {
    let items: readonly Value[];
    try {
      const list = this.evaluate(node.list);
      // An absent key: PlantUML goes over nothing.
      if (list === "") return "next";
      if (!isJson(list)) throw new NotComputable("not a list");
      items = Array.isArray(list)
        ? (list as readonly Value[])
        : Object.keys(list);
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      this.skipLoop(node, "foreach", error);
      return "next";
    }
    for (const entry of items) {
      this.assign(node.name, item(entry));
      const flow = this.execute(node.body, sink, true);
      if (flow !== "next") return flow;
    }
    return "next";
  }

  private skipLoop(
    node: { readonly statement: Statement },
    kind: string,
    error: NotComputable,
  ): void {
    this.options.note(
      `\`!${kind}\` loop body was not expanded (${error.message}) — macros declared inside it are not part of the model.`,
      node.statement,
    );
  }

  // ── Calls ─────────────────────────────────────────────────────────

  private nested<T>(run: () => T): T {
    if (++this.depth > MAX_CALL_DEPTH) throw new ExpansionLimitError();
    try {
      return run();
    } finally {
      this.depth--;
    }
  }

  private bind(macro: Macro, args: readonly string[]): Map<string, Value> {
    const positionals: string[] = [];
    const named: [string, string][] = [];
    for (const raw of args) {
      const keyword = keywordArg(raw);
      if (keyword && macro.params.some((p) => p.name === keyword.name)) {
        named.push([keyword.name, raw.slice(keyword.length)]);
      } else positionals.push(raw);
    }
    const names = macro.params.map((p) => p.name);
    const bound = bindArguments(names, positionals, named);
    if (bound.size < positionals.length + new Set(named.map(([n]) => n)).size) {
      throw new NotComputable("too many arguments");
    }
    const vars = new Map<string, Value>();
    for (const [name, text] of bound) {
      vars.set(name, this.argument(text, macro.unquoted));
    }
    for (const { name, fallback } of macro.params) {
      if (vars.has(name)) continue;
      if (fallback == undefined) {
        throw new NotComputable(`argument \`${name}\` is missing`);
      }
      vars.set(name, this.argument(fallback, false));
    }
    return vars;
  }

  /** Argument value: an expression, or plain text for `!unquoted`. */
  private argument(text: string, unquoted: boolean): Value {
    if (text === "") return "";
    if (unquoted) return this.expandText(unquote(text) ?? text);
    try {
      return this.evaluate(text);
    } catch (error) {
      if (!(error instanceof ExpressionSyntaxError)) throw error;
      return this.expandText(text);
    }
  }

  private pick(name: string, args: readonly string[]): Macro | undefined {
    const candidates = this.macros.get(name);
    if (!candidates) return undefined;
    const fits = (macro: Macro): boolean =>
      args.length <= macro.params.length &&
      macro.params.filter((p) => p.fallback === undefined).length <=
        args.length;
    return (
      candidates.find((m) => m.params.length === args.length) ??
      candidates.find((m) => fits(m)) ??
      candidates.at(-1)
    );
  }

  /** Text a macro produces and the value it returns. */
  private invoke(
    macro: Macro,
    args: readonly string[],
  ): { readonly text: string; readonly result?: Value } {
    return this.nested(() => {
      const frame: Frame = { vars: this.bind(macro, args) };
      const out = collector();
      this.frames.push(frame);
      try {
        this.execute(macro.body, out.sink, true);
      } finally {
        this.frames.pop();
      }
      return {
        text: out.text().replace(/\r?\n$/u, ""),
        result: frame.result,
      };
    });
  }

  call = (name: string, args: readonly string[]): Value => {
    if (name.startsWith("%")) return this.builtin(name, args);
    const macro = this.pick(name, args);
    if (!macro) throw new NotComputable(`\`${name}\` is not defined`);
    const { text, result } = this.invoke(macro, args);
    if (macro.kind === "define") return text;
    if (result === undefined) {
      throw new NotComputable(`\`${name}\` returned nothing`);
    }
    return result;
  };

  private functionExists(name: string): boolean {
    if (this.macros.has(name) || BUILTINS.has(name)) return true;
    const { includes, isC4Macro } = this.options;
    if (
      isC4Macro(name) ||
      C4_HELPERS.has(name) ||
      C4_VALUE_FUNCTIONS.has(name)
    ) {
      const file = C4_FILES.find(([macro]) => macro.test(name))![1];
      if (this.c4Macros.has(name) || includes.some((i) => file.test(i)))
        return true;
    }
    if (name.startsWith("$") && includes.some((i) => !C4_INCLUDE_RE.test(i))) {
      throw new NotComputable(`\`${name}\` may come from an included library`);
    }
    return false;
  }

  private builtin(name: string, args: readonly string[]): Value {
    const pure = Object.hasOwn(PURE_BUILTINS, name)
      ? PURE_BUILTINS[name]
      : undefined;
    const value = (index: number): Value => this.evaluate(args[index] ?? '""');
    if (pure) {
      if (args.length < pure.length) {
        throw new NotComputable(`\`${name}()\` needs an argument`);
      }
      return pure(...args.map((a) => this.evaluate(a)));
    }
    switch (name) {
      case "%variable_exists": {
        return this.exists(stringify(value(0))) ? 1 : 0;
      }
      case "%function_exists": {
        return this.functionExists(stringify(value(0))) ? 1 : 0;
      }
      case "%get_variable_value": {
        const found = this.lookup(stringify(value(0)));
        if (found === undefined) throw new NotComputable("no such variable");
        return found;
      }
      case "%set_variable_value": {
        this.assign(stringify(value(0)), value(1), "global");
        return "";
      }
      case "%call_user_func": {
        return this.call(stringify(value(0)), args.slice(1));
      }
      default: {
        throw new NotComputable(`\`${name}()\` is not supported`);
      }
    }
  }

  // ── Text ──────────────────────────────────────────────────────────

  /** `text` with variables and calls replaced, as one string. */
  private expandText(text: string): string {
    const out = collector();
    this.scan({ text, at: 0 }, 0, text.length, out.sink, false);
    return out.text();
  }

  private expandLine(
    statement: Statement,
    sink: Sink,
    generated: boolean,
  ): void {
    const { text, at } = statement;
    if (text.trimStart().startsWith("'")) {
      sink.copy(text, at, generated);
      return;
    }
    this.step(text.length);
    this.scan(statement, 0, text.length, sink, generated);
  }

  /** Expand `[from, to)` of the statement's text into `sink`. */
  private scan(
    statement: Statement,
    from: number,
    to: number,
    sink: Sink,
    generated: boolean,
  ): void {
    const { text, at } = statement;
    let copied = from;
    const flush = (end: number): void => {
      if (end > copied) {
        sink.copy(text.slice(copied, end), at + copied, generated);
      }
    };
    let i = from;
    while (i < to) {
      const name = nameAt(text, i);
      if (name === undefined) {
        i++;
        continue;
      }
      const end = i + name.length;
      const c4 = this.c4Call(text, name, i, to);
      if (c4) {
        for (const edit of c4.edits) {
          flush(edit.from);
          this.step(edit.text.length);
          sink.put(edit.text, at + edit.from, at + edit.to, generated);
          copied = edit.to;
        }
        i = c4.end;
        continue;
      }
      const found = this.replacement(text, name, i, end);
      if (found === undefined) {
        i = end;
        continue;
      }
      // `##` glues the value to its neighbours.
      const start = text.startsWith("##", i - 2) && i - 2 >= copied ? i - 2 : i;
      const stop = text.startsWith("##", found.end) ? found.end + 2 : found.end;
      flush(start);
      this.step(found.text.length);
      sink.put(
        found.text,
        at + i,
        at + found.end,
        generated || found.generated,
      );
      copied = stop;
      i = stop;
    }
    flush(to);
  }

  /** What the name at `[start, end)` of `text` expands to, if anything. */
  private replacement(
    text: string,
    name: string,
    start: number,
    end: number,
  ):
    | {
        readonly text: string;
        readonly end: number;
        readonly generated: boolean;
      }
    | undefined {
    const variable = this.lookup(name);
    if (variable !== undefined) {
      const path = this.jsonPath(text, end, variable);
      const value = stringify(path.value);
      return {
        text: value,
        end: path.end,
        generated:
          holdsCall(value) || (this.constants.has(name) && value.includes("(")),
      };
    }
    const atStart = text.slice(0, start).trim() === "";
    const open = atStart ? skipSpace(text, end) : end;
    if (text[open] !== "(") return undefined;
    const isHelper = atStart && C4_HELPERS.has(name) && !this.macros.has(name);
    if (!isHelper && !this.callable(name)) return undefined;
    const close = closingIndex(text, open);
    if (close === -1) return undefined;
    const args = splitArgs(text, open, close).map((a) => a.text);
    if (isHelper) {
      const macro = this.helperAsMacro(name, args);
      if (macro === undefined) this.unexpanded.add(name);
      return {
        text: macro ?? text.slice(start, close + 1),
        end: close + 1,
        generated: true,
      };
    }
    try {
      const expanded = this.callText(name, args);
      return {
        text: expanded.text,
        end: close + 1,
        generated: expanded.generated,
      };
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      if (this.macros.has(name)) {
        this.unexpanded.add(name);
      }
      return undefined;
    }
  }

  /** The C4 macro that draws what a call of a library helper does, for the
   *  macros of the source that call the helpers themselves. */
  private helperAsMacro(
    name: string,
    args: readonly string[],
  ): string | undefined {
    const params = HELPER_PARAMS[name];
    if (params?.length !== args.length) return undefined;
    try {
      const value = (arg: string): string =>
        stringify(this.argument(arg, false));
      if (name === "$getRel") {
        // `$up("<<..", "..>>")` is not computed: only the heads matter.
        const heads = stringify(this.lookup(args[0]) ?? args[0]);
        return callOf(relationMacro(heads), params, args.slice(1).map(value));
      }
      const [shape, type, ...values] = args.map(value);
      const element = elementMacro(shape, type);
      if (element === undefined) return undefined;
      if (element.tag !== undefined) {
        const at = params.indexOf("tags") - 2;
        values[at] = [element.tag, values[at]].filter(Boolean).join("+");
      }
      return callOf(element.macro, params, values);
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      return undefined;
    }
  }

  private callable(name: string): boolean {
    if (name.startsWith("%")) return !TEXT_BUILTINS.has(name);
    return this.macros.has(name);
  }

  private callText(
    name: string,
    args: readonly string[],
  ): { readonly text: string; readonly generated: boolean } {
    let target = name;
    let rest = args;
    if (name === "%invoke_procedure") {
      target = stringify(this.evaluate(args[0] ?? '""'));
      rest = args.slice(1);
    }
    const macro = this.pick(target, rest);
    if (!macro || macro.kind === "function") {
      const value = stringify(this.call(target, rest));
      return { text: value, generated: holdsCall(value) };
    }
    return { text: this.invoke(macro, rest).text, generated: true };
  }

  /** `.key` / `[0]` after a JSON variable in text. */
  private jsonPath(
    text: string,
    from: number,
    value: Value,
  ): { readonly value: Value; readonly end: number } {
    let current = value;
    let end = from;
    const stepAt = (index: number): RegExpExecArray | null =>
      /^(?:\.([\p{L}_][\p{L}\p{N}_]*)|\[(\d+)\])/u.exec(
        text.slice(index, index + 200),
      );
    while (isJson(current)) {
      const step = stepAt(end);
      if (!step) break;
      const key = step[1] ?? Number(step[2]);
      // Nothing can be read out of an absent key.
      if (!Object.hasOwn(current, key) && stepAt(end + step[0].length)) break;
      try {
        current = member(current, key);
      } catch (error) {
        if (!(error instanceof NotComputable)) throw error;
        break;
      }
      end += step[0].length;
    }
    return { value: current, end };
  }

  /**
   * A C4 macro call keeps its shape — only its arguments are expanded,
   * each re-quoted, so a comma or a quote in a value stays inside the
   * argument it came from. `undefined` when `name` does not open one.
   */
  private c4Call(
    text: string,
    name: string,
    start: number,
    to: number,
  ): { readonly end: number; readonly edits: readonly Edit[] } | undefined {
    if (!this.options.isC4Macro(name)) return undefined;
    const open = skipSpace(text, start + name.length);
    if (text[open] !== "(") return undefined;
    const close = closingIndex(text, open);
    if (close === -1 || close >= to) return undefined;
    const edits: Edit[] = [];
    for (const arg of splitArgs(text, open, close)) {
      const expanded = this.c4Argument(arg);
      if (!expanded) continue;
      edits.push({
        from: arg.start + expanded.offset,
        to: arg.start + arg.text.length,
        text: expanded.text,
      });
    }
    return { end: close + 1, edits };
  }

  /** The argument's new source text, or `undefined` to keep it. */
  private c4Argument(
    arg: RawArg,
  ): { readonly text: string; readonly offset: number } | undefined {
    const offset = keywordArg(arg.text)?.length ?? 0;
    const raw = arg.text.slice(offset);
    if (raw === "") return undefined;
    const quoted = unquote(raw);
    const joined = quoted === undefined ? this.concatenation(raw) : undefined;
    const inner = quoted ?? raw;
    const value = joined ?? this.expandText(inner);
    if (value === inner) return undefined;
    // `!define NAME "text"` brings its own quotes, a variable has none.
    const isVariable =
      inner.startsWith("$") && !this.constants.has(nameAt(inner, 0) ?? "");
    return {
      text: asC4Arg(
        isVariable ? value : (unquote(value) ?? value),
        quoted === undefined,
      ),
      offset,
    };
  }

  /** `$prefix + "_api"` as an argument. */
  private concatenation(raw: string): string | undefined {
    if (!raw.includes("+")) return undefined;
    const first = raw[0];
    if (first !== "$" && first !== '"' && first !== "'" && first !== "%") {
      return undefined;
    }
    if (first !== "$" && first !== "%" && stringEnd(raw, 0) === -1) {
      return undefined;
    }
    try {
      return stringify(this.evaluate(raw));
    } catch (error) {
      if (!(error instanceof NotComputable)) throw error;
      return undefined;
    }
  }
}
