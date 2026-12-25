import { parseDocument } from "yaml";

import {
  documentToPlain,
  YAML_PARSE_OPTIONS,
} from "../../../src/formats/_shared/yamlSourceMap";

const yaml = (services: number): string =>
  [
    "x-env: &env { A: a }",
    "x-defaults: &defaults { restart: always, environment: *env }",
    "services:",
    ...Array.from({ length: services }, (_, i) => `  s${i}: { <<: *defaults }`),
  ].join("\n");

describe("documentToPlain", () => {
  it("reads a file where hundreds of services share an anchor", () => {
    const plain = documentToPlain(
      parseDocument(yaml(400), YAML_PARSE_OPTIONS),
    ) as { services: Record<string, unknown> };
    expect(plain.services.s399).toEqual({
      restart: "always",
      environment: { A: "a" },
    });
  });

  it("still refuses an alias bomb", () => {
    const levels = Array.from({ length: 9 }, (_, i) => {
      const aliases = Array.from({ length: 9 }, () => `*l${i}`).join(", ");
      return `l${i + 1}: &l${i + 1} [${aliases}]`;
    });
    const document = parseDocument(["l0: &l0 [x]", ...levels].join("\n"));
    expect(() => documentToPlain(document)).toThrow(/alias/u);
  });
});
