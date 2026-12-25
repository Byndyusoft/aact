import {
  closingIndex,
  jsonStringEnd,
  nameAt,
  skipSpace,
  splitArgs,
} from "./scan";
import type { Value } from "./values";
import {
  ExpressionSyntaxError,
  isJson,
  isTrue,
  member,
  NotComputable,
  stringify,
} from "./values";

/** What an expression needs from the running preprocessor. */
export interface ExpressionHost {
  /** Value of a variable or `!define`; `undefined` when not set. */
  readonly lookup: (name: string) => Value | undefined;
  /** Why an assigned variable has no value. */
  readonly failure: (name: string) => string | undefined;
  /** Call a user function or a `%builtin`; arguments are source text. */
  readonly call: (name: string, args: readonly string[]) => Value;
}

type Thunk = (host: ExpressionHost) => Value;

const compare = (a: Value, b: Value): number => {
  if (typeof a === "number" && typeof b === "number") return a - b;
  const left = stringify(a);
  const right = stringify(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
};

/** Integers are calculated with; anything else, a number out of JSON
 *  included, is put together as text: `"7" - 1` is `71`, `"7" * 2` is
 *  `7*2`. */
const arithmetic =
  (sign: string, apply: (x: number, y: number) => number) =>
  (a: Value, b: Value): Value => {
    if (typeof a !== "number" || typeof b !== "number") {
      return stringify(a) + sign + stringify(b);
    }
    const result = Math.trunc(apply(a, b));
    if (!Number.isFinite(result)) throw new NotComputable("division by zero");
    return result;
  };

/** PlantUML has no such operator: `!$o.i` is the text `!7`, always true.
 *  aact reads it for what is computed. */
const not = (value: Value): Value => {
  if (typeof value === "string") return `!${value}`;
  return isTrue(value) ? 0 : 1;
};

const negate = (value: Value): number => {
  if (typeof value !== "number") {
    throw new NotComputable("arithmetic on a non-number");
  }
  return -value;
};

type Operator = (a: Thunk, b: Thunk) => Thunk;
const strict =
  (apply: (a: Value, b: Value) => Value): Operator =>
  (a, b) =>
  (host) =>
    apply(a(host), b(host));
const test = (accept: (order: number) => boolean): Operator =>
  strict((a, b) => (accept(compare(a, b)) ? 1 : 0));

/** Binary operators, loosest first; longer spellings before shorter. */
const LEVELS: readonly (readonly (readonly [string, Operator])[])[] = [
  [["||", (a, b) => (h) => (isTrue(a(h)) || isTrue(b(h)) ? 1 : 0)]],
  [["&&", (a, b) => (h) => (isTrue(a(h)) && isTrue(b(h)) ? 1 : 0)]],
  [
    ["==", test((o) => o === 0)],
    ["!=", test((o) => o !== 0)],
  ],
  [
    ["<=", test((o) => o <= 0)],
    [">=", test((o) => o >= 0)],
    ["<", test((o) => o < 0)],
    [">", test((o) => o > 0)],
  ],
  [
    ["+", strict(arithmetic("", (x, y) => x + y))],
    ["-", strict(arithmetic("", (x, y) => x - y))],
  ],
  [
    ["*", strict(arithmetic("*", (x, y) => x * y))],
    ["/", strict(arithmetic("/", (x, y) => x / y))],
  ],
];

const INTEGER_RE = /\d+(?![\w.])/uy;
/** PlantUML knows fractions and exponents in JSON only. */
const JSON_NUMBER_RE = /-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?![\w.])/uy;
const JSON_WORDS: ReadonlySet<string> = new Set(["true", "false", "null"]);

/** `\\`, `\n` and `\t` stay: they are read with the text they end up in. */
const decodeJsonText = (source: string): string =>
  source.replaceAll(/\\(?:u([\dA-Fa-f]{4})|.)/gu, (pair, code?: string) => {
    if (code) return String.fromCodePoint(Number.parseInt(code, 16));
    return pair === String.raw`\"` || pair === String.raw`\/` ? pair[1] : pair;
  });

class Parser {
  private at = 0;
  /** Open `[` / `{` literals around the current position. */
  private jsonDepth = 0;

  constructor(private readonly text: string) {}

  parse(): Thunk {
    const result = this.binary(0);
    if (skipSpace(this.text, this.at) < this.text.length) this.fail();
    return result;
  }

  private fail(): never {
    throw new ExpressionSyntaxError(`cannot read \`${this.text.trim()}\``);
  }

  private take(token: string): boolean {
    const start = skipSpace(this.text, this.at);
    if (!this.text.startsWith(token, start)) return false;
    this.at = start + token.length;
    return true;
  }

  private binary(level: number): Thunk {
    if (level === LEVELS.length) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const operator = LEVELS[level].find(([token]) => this.take(token));
      if (!operator) return left;
      left = operator[1](left, this.binary(level + 1));
    }
  }

  private unary(): Thunk {
    const number = this.number();
    if (number) return number;
    if (this.take("!")) {
      const operand = this.unary();
      return (h) => not(operand(h));
    }
    if (this.take("-")) {
      const operand = this.unary();
      return (h) => negate(operand(h));
    }
    return this.access(this.primary());
  }

  /** `.key` and `[index]` after a JSON value. */
  private access(base: Thunk): Thunk {
    let value = base;
    for (;;) {
      const target = value;
      if (this.text[this.at] === ".") {
        const key = nameAt(this.text, this.at + 1);
        if (key === undefined) return value;
        this.at += 1 + key.length;
        value = (h) => member(json(target(h)), key);
      } else if (this.text[this.at] === "[") {
        this.at++;
        const key = this.binary(0);
        if (!this.take("]")) this.fail();
        value = (h) => member(json(target(h)), key(h));
      } else return value;
    }
  }

  private primary(): Thunk {
    if (this.take("(")) {
      const inner = this.binary(0);
      if (!this.take(")")) this.fail();
      return inner;
    }
    if (this.take("[")) return this.list("]", () => this.binary(0));
    if (this.take("{")) return this.object();

    const start = skipSpace(this.text, this.at);
    const ch = this.text[start];
    if (ch === '"' || ch === "'") {
      const inJson = ch === '"' && this.jsonDepth > 0;
      const end = inJson
        ? jsonStringEnd(this.text, start)
        : this.text.indexOf(ch, start + 1) + 1;
      if (end <= 0) this.fail();
      this.at = end;
      const source = this.text.slice(start + 1, end - 1);
      const literal = inJson ? decodeJsonText(source) : source;
      return () => literal;
    }
    return this.reference(start);
  }

  private number(): Thunk | undefined {
    const pattern = this.jsonDepth > 0 ? JSON_NUMBER_RE : INTEGER_RE;
    pattern.lastIndex = skipSpace(this.text, this.at);
    const match = pattern.exec(this.text);
    if (!match) return undefined;
    this.at = pattern.lastIndex;
    const [source] = match;
    // Anything but an integer is only ever printed, as it is written.
    const literal = /^-?\d+$/u.test(source) ? Number(source) : source;
    return () => literal;
  }

  private reference(start: number): Thunk {
    const name = nameAt(this.text, start);
    if (name === undefined) return this.fail();
    if (this.jsonDepth > 0 && JSON_WORDS.has(name)) {
      const word = JSON.parse(name) as Value;
      this.at = start + name.length;
      return () => word;
    }
    this.at = start + name.length;
    if (this.text[this.at] === "(") {
      const close = closingIndex(this.text, this.at);
      if (close === -1) this.fail();
      const args = splitArgs(this.text, this.at, close).map((a) => a.text);
      this.at = close + 1;
      return (h) => h.call(name, args);
    }
    return (h) => {
      const value = h.lookup(name);
      if (value !== undefined) return value;
      if (name.startsWith("$")) {
        const failure = h.failure(name);
        throw new NotComputable(
          failure === undefined
            ? `\`${name}\` is not set`
            : `\`${name}\` has no value: ${failure}`,
        );
      }
      return name;
    };
  }

  private list(close: string, item: () => Thunk): Thunk {
    const items: Thunk[] = [];
    this.jsonDepth++;
    if (!this.take(close)) {
      do items.push(item());
      while (this.take(","));
      if (!this.take(close)) this.fail();
    }
    this.jsonDepth--;
    return (h) => items.map((thunk) => thunk(h));
  }

  private object(): Thunk {
    const entries = this.list("}", () => {
      const key = this.primary();
      if (!this.take(":")) this.fail();
      const value = this.binary(0);
      return (h) => [key(h), value(h)];
    });
    return (h) =>
      Object.fromEntries(
        (entries(h) as readonly (readonly Value[])[]).map(([k, v]) => [
          stringify(k),
          v,
        ]),
      );
  }
}

const json = (value: Value): Value => {
  if (!isJson(value)) throw new NotComputable("not a JSON value");
  return value;
};

/** Parsed expressions by source text: loop bodies evaluate the same
 *  few expressions thousands of times. */
export type ExpressionCache = Map<string, Thunk>;

/** @throws {NotComputable} */
export const evaluate = (
  text: string,
  host: ExpressionHost,
  cache: ExpressionCache,
): Value => {
  let thunk = cache.get(text);
  if (thunk === undefined) {
    thunk = new Parser(text).parse();
    cache.set(text, thunk);
  }
  return thunk(host);
};
