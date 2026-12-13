import { isMap, parseAllDocuments, parseDocument } from "yaml";

import {
  assertYamlParsed,
  findKeyPair,
  keyLocation,
  rangeToLocation,
  valueLocationFor,
  YAML_PARSE_OPTIONS,
  YamlParseError,
} from "../../../src/formats/_shared/yamlSourceMap";

const sample = `services:
  api:
    image: node:20
  db:
    image: postgres:13
`;

const table = (): { source: string; file: string } =>
  Object.freeze({ source: sample, file: "compose.yml" });

const parseSample = () => parseDocument(sample, { keepSourceTokens: true });

describe("rangeToLocation", () => {
  it("undefined range → undefined", () => {
    // Required nullable param — explicit undefined hits early-return branch.
    // eslint-disable-next-line unicorn/no-useless-undefined
    expect(rangeToLocation(table(), undefined)).toBeUndefined();
  });

  it("converts offset-triple [start, valueEnd, nodeEnd] → SourceLocation", () => {
    const loc = rangeToLocation(table(), [0, 0, 8]);
    expect(loc).toBeDefined();
    expect(loc?.file).toBe("compose.yml");
    expect(loc?.start.line).toBe(1);
    expect(loc?.start.col).toBe(1);
    expect(loc?.start.offset).toBe(0);
    expect(loc?.end.offset).toBe(8);
  });

  it("converts numeric offset → zero-length range at offset", () => {
    // `services:\n` is 10 chars. Offset 12 = line 2, col 3 → `a` of `api:`.
    const loc = rangeToLocation(table(), 12);
    expect(loc?.start.offset).toBe(loc?.end.offset);
    expect(loc?.start.line).toBe(2);
    expect(loc?.start.col).toBe(3);
  });

  it("offset 0 maps to line 1, col 1", () => {
    const loc = rangeToLocation(table(), [0, 0, 0]);
    expect(loc?.start).toEqual({ line: 1, col: 1, offset: 0 });
  });

  it("negative offset clamps to zero (start of file)", () => {
    const loc = rangeToLocation(table(), -5);
    expect(loc?.start.offset).toBe(0);
    expect(loc?.start.line).toBe(1);
    expect(loc?.start.col).toBe(1);
  });

  it("offset past end of source clamps to source length", () => {
    const loc = rangeToLocation(table(), [0, 0, sample.length + 100]);
    expect(loc?.end.offset).toBe(sample.length);
  });

  it("end defaults to start when triple has only [start, valueEnd]", () => {
    const loc = rangeToLocation(table(), [3, 5] as unknown as [
      number,
      number,
      number,
    ]);
    expect(loc?.end.offset).toBe(loc?.start.offset);
    expect(loc?.start.offset).toBe(3);
  });
});

describe("findKeyPair", () => {
  it("returns pair when key exists in mapping", () => {
    const doc = parseSample();
    expect(doc.contents).toBeDefined();
    if (!doc.contents || !isMap(doc.contents)) throw new Error("expected map");
    const pair = findKeyPair(doc.contents, "services");
    expect(pair).toBeDefined();
  });

  it("returns undefined when key not found", () => {
    const doc = parseSample();
    expect(findKeyPair(doc.contents ?? undefined, "missing")).toBeUndefined();
  });

  it("returns undefined when node is not a map", () => {
    const doc = parseDocument("just a scalar", { keepSourceTokens: true });
    expect(findKeyPair(doc.contents ?? undefined, "x")).toBeUndefined();
  });

  it("returns undefined when node is undefined", () => {
    expect(findKeyPair(undefined, "x")).toBeUndefined();
  });
});

describe("keyLocation", () => {
  it("returns location of the key token", () => {
    const doc = parseSample();
    const servicesPair = findKeyPair(doc.contents ?? undefined, "services");
    const loc = keyLocation(table(), servicesPair);
    expect(loc?.file).toBe("compose.yml");
    expect(loc?.start.line).toBe(1);
    expect(loc?.start.col).toBe(1);
  });

  it("returns undefined when pair is undefined", () => {
    // Required nullable param — explicit undefined hits early-return branch.
    // eslint-disable-next-line unicorn/no-useless-undefined
    expect(keyLocation(table(), undefined)).toBeUndefined();
  });

  it("nested key location maps to correct line", () => {
    const doc = parseSample();
    const servicesPair = findKeyPair(doc.contents ?? undefined, "services");
    const apiPair = findKeyPair(servicesPair?.value as never, "api");
    const loc = keyLocation(table(), apiPair);
    expect(loc?.start.line).toBe(2);
  });
});

describe("valueLocationFor", () => {
  it("returns location of value scalar", () => {
    const doc = parseSample();
    const servicesPair = findKeyPair(doc.contents ?? undefined, "services");
    const apiPair = findKeyPair(servicesPair?.value as never, "api");
    const loc = valueLocationFor(table(), apiPair?.value as never, "image");
    expect(loc?.start.line).toBe(3);
    // `image:` value `node:20` starts after `    image: ` (4 spaces + 'image: ').
    expect(loc?.start.col).toBeGreaterThan(1);
  });

  it("returns undefined when key not found in map", () => {
    const doc = parseSample();
    const loc = valueLocationFor(table(), doc.contents ?? undefined, "missing");
    expect(loc).toBeUndefined();
  });

  it("returns undefined when map node is undefined", () => {
    expect(valueLocationFor(table(), undefined, "x")).toBeUndefined();
  });
});

describe("findKeyPair — merge keys", () => {
  const merged = `base: &base
  depends_on: db
  image: base
other: &other
  image: other
  ports: x
svc:
  <<: [*base, *other]
  image: own
inline:
  <<: {extra: 1}
twice:
  <<: [*other, *other]
`;
  const doc = () => parseDocument(merged, YAML_PARSE_OPTIONS);
  const node = (d: ReturnType<typeof doc>, key: string) =>
    d.get(key, true) as Parameters<typeof findKeyPair>[0];

  it("own keys win over merged ones", () => {
    const d = doc();
    const pair = findKeyPair(node(d, "svc"), "image", d);
    expect((pair?.value as { value: unknown }).value).toBe("own");
  });

  it("follows merge sources in order, pointing at the anchor", () => {
    const d = doc();
    const t = { source: merged, file: "x.yml" };
    expect(
      valueLocationFor(t, node(d, "svc"), "depends_on", d)?.start.line,
    ).toBe(2);
    expect(valueLocationFor(t, node(d, "svc"), "ports", d)?.start.line).toBe(6);
  });

  it("follows an inline merge map without a document", () => {
    const d = doc();
    expect(findKeyPair(node(d, "inline"), "extra")).toBeDefined();
  });

  it("does not resolve aliases without a document", () => {
    const d = doc();
    expect(findKeyPair(node(d, "svc"), "depends_on")).toBeUndefined();
  });

  it("visits a repeated merge source once and misses cleanly", () => {
    const d = doc();
    expect(findKeyPair(node(d, "twice"), "nope", d)).toBeUndefined();
  });

  it("recognises a plain `<<` key parsed without merge support", () => {
    const d = parseDocument(merged);
    expect(findKeyPair(node(d, "svc"), "depends_on", d)).toBeDefined();
  });
});

describe("YamlParseError / assertYamlParsed", () => {
  it("passes clean documents through", () => {
    expect(() => {
      assertYamlParsed(parseDocument("a: 1"), "f.yml", "Test");
    }).not.toThrow();
  });

  it("summarises errors with file:line:col and caps the list at five", () => {
    const bad = Array.from({ length: 7 }, (_, i) => `k${i}: [`).join("\n---\n");
    const docs = parseAllDocuments(bad);
    let error: unknown;
    try {
      assertYamlParsed(docs, "f.yml", "Test");
    } catch (error_) {
      error = error_;
    }
    expect(error).toBeInstanceOf(YamlParseError);
    const e = error as YamlParseError;
    expect(e.message).toMatch(
      /^Failed to parse Test YAML f\.yml:\n {2}f\.yml:\d+:\d+ /,
    );
    expect(e.message).toMatch(/\.\.\.and \d+ more\.$/);
    expect(e.file).toBe("f.yml");
    expect(e.line).toBeGreaterThan(0);
    expect(e.column).toBeGreaterThan(0);
  });

  it("falls back to ? when an error has no position", () => {
    const e = new YamlParseError("Test", "f.yml", [{ message: "boom" }]);
    expect(e.message).toContain("f.yml:?:? boom");
    expect(e.line).toBeUndefined();
  });
});
