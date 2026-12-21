import { closingIndex, keywordArg, splitArgs } from "./scan";

/** A line, or several joined by an open bracket or a trailing `\`. */
export interface Statement {
  readonly text: string;
  /** Offset of `text` in the source being preprocessed. */
  readonly at: number;
}

export interface Param {
  readonly name: string;
  /** Default value as source text. */
  readonly fallback?: string;
}

export interface Macro {
  readonly kind: "procedure" | "function" | "define";
  readonly name: string;
  readonly unquoted: boolean;
  readonly params: readonly Param[];
  readonly body: readonly Node[];
}

export interface Branch {
  /** `undefined` for `!else`. */
  readonly condition?: string;
  readonly body: readonly Node[];
}

export type Node =
  | ({ readonly type: "text" } & Statement)
  /** A directive that is not ours to run (`!include <x>`, `!theme`). */
  | ({ readonly type: "opaque" } & Statement)
  | {
      readonly type: "assign";
      readonly scope?: "global" | "local";
      readonly name: string;
      readonly ifUnset: boolean;
      readonly value: string;
      readonly statement: Statement;
    }
  | { readonly type: "constant"; readonly name: string; readonly value: string }
  | { readonly type: "undefine"; readonly name: string }
  | { readonly type: "evaluate"; readonly value: string }
  | { readonly type: "macro"; readonly macro: Macro }
  | {
      readonly type: "if";
      readonly branches: readonly Branch[];
      readonly statement: Statement;
    }
  | {
      readonly type: "while";
      readonly condition: string;
      readonly body: readonly Node[];
      readonly statement: Statement;
    }
  | {
      readonly type: "foreach";
      readonly name: string;
      readonly list: string;
      readonly body: readonly Node[];
      readonly statement: Statement;
    }
  | { readonly type: "return"; readonly value: string }
  | { readonly type: "exit" };

/** An `!if` without `!endif` and the like: nothing can be expanded. */
export class UnbalancedBlockError extends Error {}

const DIRECTIVE_RE = /^!\s*([a-z_]+)\b/iu;
const ASSIGN_RE =
  /^!\s*(?:(global|local)\s+)?(\$?[\p{L}_][\p{L}\p{N}_]*)\s*(\?)?=(?!=)/u;
const MACRO_RE =
  /^!\s*((?:(?:unquoted|final)\s+)*)(procedure|function|definelong)\s+(\$?[\p{L}_][\p{L}\p{N}_]*)\s*/u;
const DEFINE_RE = /^!\s*define\s+(\$?[\p{L}_][\p{L}\p{N}_]*)/u;
const FOREACH_RE = /^!\s*foreach\s+(\$?[\p{L}_][\p{L}\p{N}_]*)\s+in\s+/u;
const CONDITION_RE = /^!\s*(ifdef|ifndef|if|elseif|while)\b\s*/u;

const parseParams = (text: string, open: number, close: number): Param[] =>
  splitArgs(text, open, close).map(({ text: raw }) => {
    const keyword = keywordArg(raw);
    return keyword
      ? { name: keyword.name, fallback: raw.slice(keyword.length) }
      : { name: raw };
  });

/** `!ifdef A && B` → a condition over `%variable_exists`. */
const definedCondition = (text: string, negate: boolean): string => {
  const condition = text.replaceAll(
    /[$%]?[\p{L}_][\p{L}\p{N}_]*/gu,
    (name) => `%variable_exists("${name}")`,
  );
  return negate ? `!(${condition})` : condition;
};

const conditionOf = (text: string): string => {
  const match = CONDITION_RE.exec(text);
  const rest = text.slice(match?.[0].length ?? 0).trim();
  if (match?.[1] === "ifdef") return definedCondition(rest, false);
  return match?.[1] === "ifndef" ? definedCondition(rest, true) : rest;
};

const CLOSERS: Readonly<Record<string, RegExp>> = {
  procedure: /^!\s*end\s*procedure\b/u,
  function: /^!\s*end\s*function\b/u,
  definelong: /^!\s*end\s*definelong\b/u,
  while: /^!\s*endwhile\b/u,
  foreach: /^!\s*endfor(?:each)?\b/u,
};
const BRANCH_RE = /^!\s*(elseif|else|endif)\b/u;

/** Turns the statements of a source into a tree of blocks. */
class BlockParser {
  private index = 0;

  constructor(private readonly statements: readonly Statement[]) {}

  parse(): Node[] {
    return this.until();
  }

  /** Nodes up to the line matching `closer`, which becomes current. */
  private until(closer?: RegExp): Node[] {
    const nodes: Node[] = [];
    while (this.index < this.statements.length) {
      const statement = this.statements[this.index];
      const line = statement.text.trim();
      if (closer?.test(line)) return nodes;
      this.index++;
      nodes.push(this.node(line, statement));
    }
    if (closer) throw new UnbalancedBlockError();
    return nodes;
  }

  private body(closer: RegExp): Node[] {
    const nodes = this.until(closer);
    this.index++;
    return nodes;
  }

  private node(line: string, statement: Statement): Node {
    if (!line.startsWith("!")) return { type: "text", ...statement };
    const assign = ASSIGN_RE.exec(line);
    if (assign) {
      return {
        type: "assign",
        scope: assign[1] as "global" | "local" | undefined,
        name: assign[2],
        ifUnset: assign[3] === "?",
        value: line.slice(assign[0].length).trim(),
        statement,
      };
    }
    // `!$log("x")`, `!%set_variable_value(…)`: called for its effect.
    if (/^!\s*[$%]/u.test(line)) {
      return { type: "evaluate", value: line.slice(1).trim() };
    }
    return this.directive(line, statement);
  }

  private directive(line: string, statement: Statement): Node {
    switch (DIRECTIVE_RE.exec(line)?.[1]) {
      case "unquoted":
      case "final":
      case "procedure":
      case "function":
      case "definelong": {
        return this.macro(line);
      }
      case "define": {
        return this.define(line, statement);
      }
      case "undef": {
        return { type: "undefine", name: line.replace(/^!\s*undef\s*/u, "") };
      }
      case "if":
      case "ifdef":
      case "ifndef": {
        return this.conditional(line, statement);
      }
      case "while": {
        const body = this.body(CLOSERS.while);
        return { type: "while", condition: conditionOf(line), body, statement };
      }
      case "foreach": {
        const head = FOREACH_RE.exec(line);
        const body = this.body(CLOSERS.foreach);
        return {
          type: "foreach",
          name: head?.[1] ?? "",
          list: line.slice(head?.[0].length ?? 0),
          body,
          statement,
        };
      }
      case "return": {
        return { type: "return", value: line.replace(/^!\s*return\s*/u, "") };
      }
      case "exit": {
        return { type: "exit" };
      }
      default: {
        return { type: "opaque", ...statement };
      }
    }
  }

  private macro(line: string): Node {
    const head = MACRO_RE.exec(line);
    if (!head) throw new UnbalancedBlockError();
    const [whole, modifiers, keyword, name] = head;
    let params: Param[] = [];
    let rest = line.slice(whole.length);
    if (rest.startsWith("(")) {
      const close = closingIndex(rest, 0);
      if (close === -1) throw new UnbalancedBlockError();
      params = parseParams(rest, 0, close);
      rest = rest.slice(close + 1).trim();
    }
    const inline = /^!?\s*return\b/u.exec(rest);
    const body: readonly Node[] = inline
      ? [{ type: "return", value: rest.slice(inline[0].length).trim() }]
      : this.body(CLOSERS[keyword]);
    return {
      type: "macro",
      macro: {
        kind:
          keyword === "definelong"
            ? "define"
            : (keyword as "procedure" | "function"),
        name,
        unquoted: keyword === "definelong" || modifiers.includes("unquoted"),
        params,
        body,
      },
    };
  }

  private define(line: string, statement: Statement): Node {
    const head = DEFINE_RE.exec(line);
    if (!head) return { type: "opaque", ...statement };
    const rest = line.slice(head[0].length);
    if (!rest.startsWith("(")) {
      return { type: "constant", name: head[1], value: rest.trim() };
    }
    const close = closingIndex(rest, 0);
    if (close === -1) throw new UnbalancedBlockError();
    return {
      type: "macro",
      macro: {
        kind: "define",
        name: head[1],
        unquoted: true,
        params: parseParams(rest, 0, close),
        body: [
          {
            type: "text",
            text: rest.slice(close + 1).trim(),
            at: statement.at,
          },
        ],
      },
    };
  }

  private conditional(line: string, statement: Statement): Node {
    const branches: Branch[] = [];
    let condition: string | undefined = conditionOf(line);
    for (;;) {
      const body = this.until(BRANCH_RE);
      branches.push({ condition, body });
      const next = this.statements[this.index++].text.trim();
      const keyword = BRANCH_RE.exec(next)?.[1];
      if (keyword === "endif") return { type: "if", branches, statement };
      condition = keyword === "elseif" ? conditionOf(next) : undefined;
    }
  }
}

/** @throws {UnbalancedBlockError} */
export const parseBlocks = (statements: readonly Statement[]): Node[] =>
  new BlockParser(statements).parse();
