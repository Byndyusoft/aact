import type {
  CreateNodeOptions,
  DocumentOptions,
  ParseOptions,
  SchemaOptions,
  ToStringOptions,
} from "yaml";
import { Document, visit } from "yaml";

type Options = DocumentOptions &
  SchemaOptions &
  ParseOptions &
  CreateNodeOptions &
  ToStringOptions;

/** `1_000`, `0b11`, `-0x1F` and `1_0.5e3`, with the `_` taken out. */
const INTEGER_RE = /^[-+]?0[box][\da-f]+$/iu;
const FLOAT_RE = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/iu;
/** Base 60, as in `22:30`. */
const BASE_60_RE = /^[-+]?\d+(?::[0-5]?\d)+(?:\.\d*)?$/u;
/** A date, with a time or something like it. */
const DATE_RE = /^\d{4}-\d{1,2}-\d{1,2}(?:[t ][\d:.+\-z ]+)?$/iu;
const WORD_RE = /^(?:y|n|yes|no|on|off)$/iu;

/** Docker and Kubernetes read YAML 1.1, where more texts than in 1.2 are
 *  a number, a boolean or a date. */
const isOnlyTextInYaml12 = (text: string): boolean =>
  (!text.startsWith("_") &&
    [INTEGER_RE, FLOAT_RE].some((re) => re.test(text.replaceAll("_", "")))) ||
  BASE_60_RE.test(text) ||
  DATE_RE.test(text) ||
  WORD_RE.test(text);

/** `YAML.stringify`, with every string safe for a YAML 1.1 reader. */
export const stringifyYaml = (value: unknown, options?: Options): string => {
  const document = new Document(value, options);
  visit(document, {
    Scalar: (_, node) => {
      if (typeof node.value === "string" && isOnlyTextInYaml12(node.value)) {
        node.type = "QUOTE_DOUBLE";
      }
    },
  });
  return document.toString(options);
};
