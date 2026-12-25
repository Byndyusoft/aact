/** `[[:alpha:]]` and its like, as Go defines them. */
const POSIX_CLASSES: Readonly<Record<string, string>> = {
  alnum: "0-9A-Za-z",
  alpha: "A-Za-z",
  ascii: String.raw`\x00-\x7f`,
  blank: String.raw`\t `,
  cntrl: String.raw`\x00-\x1f\x7f`,
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: String.raw`!-\/:-@\[-\`{-~`,
  space: String.raw`\t\n\v\f\r `,
  upper: "A-Z",
  word: String.raw`\w`,
  xdigit: "0-9A-Fa-f",
};

/** Escapes that mean the same in both, any punctuation among them. */
const SHARED_ESCAPE_RE = /^\\(?:[dswfnrtv]|x[\da-f]{2}|[^\da-z])/iu;

/** From one `[` to its `]`, for JavaScript. */
const translateClass = (
  source: string,
  start: number,
): { text: string; end: number } | undefined => {
  let at = start + 1;
  let text = "[";
  if (source[at] === "^") {
    text += "^";
    at++;
  }
  // A `]` that comes first is a member.
  if (source[at] === "]") {
    text += String.raw`\]`;
    at++;
  }
  while (at < source.length) {
    const rest = source.slice(at);
    if (rest.startsWith("]")) return { text: `${text}]`, end: at + 1 };
    if (rest.startsWith("[:")) {
      const [whole, name] = /^\[:(\w+):\]/u.exec(rest) ?? [""];
      if (!name || !Object.hasOwn(POSIX_CLASSES, name)) return undefined;
      text += POSIX_CLASSES[name];
      at += whole.length;
      continue;
    }
    const [escape] = SHARED_ESCAPE_RE.exec(rest) ?? [rest[0]];
    if (escape === "\\") return undefined;
    text += escape;
    at += escape.length;
  }
  return undefined;
};

/** A Go pattern as one of JavaScript; `undefined` when it has something
 *  that differs and is not translated here. */
const translate = (source: string): string | undefined => {
  let text = "";
  let at = 0;
  while (at < source.length) {
    const rest = source.slice(at);
    if (rest.startsWith("[")) {
      const group = translateClass(source, at);
      if (!group) return undefined;
      text += group.text;
      at = group.end;
      continue;
    }
    // Look-around does not exist in Go, and `(?i)` inside a pattern not
    // in every supported Node.js.
    const [token] = /^(?:\(\?(?:P?<(?![=!])|:)|\\b)/iu.exec(rest) ??
      SHARED_ESCAPE_RE.exec(rest) ?? [rest[0]];
    if (token === "\\" || (token === "(" && rest[1] === "?")) return undefined;
    text += token === "(?P<" ? "(?<" : token;
    at += token.length;
  }
  return text;
};

/**
 * What an `images:` name of a kustomization stands for. Kustomize puts the
 * name into a Go regular expression as it is. `undefined` when it does not
 * compile, or cannot be said in JavaScript.
 */
export const imagePattern = (name: string): RegExp | undefined => {
  const flag = /^\(\?i\)/u.exec(name)?.[0] ?? "";
  const pattern = translate(name.slice(flag.length));
  if (pattern === undefined) return undefined;
  try {
    // The group lets `*` follow, as Go does.
    return new RegExp(
      `(?:^)${pattern}(:[a-zA-Z0-9_.{}-]*)?(@[a-zA-Z0-9]+([.+_-][a-zA-Z0-9]+)*:[a-zA-Z0-9_.{}-]*)?$`,
      flag && "i",
    );
  } catch {
    return undefined;
  }
};
