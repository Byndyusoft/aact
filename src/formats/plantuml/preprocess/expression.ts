import { closingIndex, nameAt, skipSpace, splitArgs, stringEnd } from "./scan";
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

const arithmetic = (
  a: Value,
  b: Value,
  apply: (x: number, y: number) => number,
): number => {
  if (typeof a !== "number" || typeof b !== "number") {
    throw new NotComputable("arithmetic on a non-number");
  }
  const result = Math.trunc(apply(a, b));
  if (!Number.isFinite(result)) throw new NotComputable("division by zero");
  return result;
};

const add = (a: Value, b: Value): Value =>
  typeof a === "number" && typeof b === "number"
    ? a + b
    : stringify(a) + stringify(b);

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
    ["+", strict(add)],
    ["-", strict((a, b) => arithmetic(a, b, (x, y) => x - y))],
  ],
  [
    ["*", strict((a, b) => arithmetic(a, b, (x, y) => x * y))],
    ["/", strict((a, b) => arithmetic(a, b, (x, y) => x / y))],
  ],
];

class Parser {
  private at = 0;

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
    if (this.take("!")) {
      const operand = this.unary();
      return (h) => (isTrue(operand(h)) ? 0 : 1);
    }
    if (this.take("-")) {
      const operand = this.unary();
      return (h) => arithmetic(0, operand(h), (x, y) => x - y);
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
      const end = stringEnd(this.text, start);
      if (end === -1) this.fail();
      this.at = end;
      const literal = this.text.slice(start + 1, end - 1);
      return () => literal;
    }
    const digits = /\d+(?![\w.])/uy;
    digits.lastIndex = start;
    const number = digits.exec(this.text);
    if (number) {
      this.at = start + number[0].length;
      const literal = Number(number[0]);
      return () => literal;
    }
    return this.reference(start);
  }

  private reference(start: number): Thunk {
    const name = nameAt(this.text, start);
    if (name === undefined) return this.fail();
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
        throw new NotComputable(`\`${name}\` is not set`);
      }
      return name;
    };
  }

  private list(close: string, item: () => Thunk): Thunk {
    const items: Thunk[] = [];
    if (!this.take(close)) {
      do items.push(item());
      while (this.take(","));
      if (!this.take(close)) this.fail();
    }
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
