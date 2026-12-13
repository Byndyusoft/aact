import type { ErrorLocation } from "./server.js";

/**
 * Where a load failed. Parsers that know attach `file` / `line` /
 * `column` to the error (aact 3.1.1+); older ones only lead the
 * message with `line:column`, which is read as a fallback.
 */
export const errorLocation = (
  error: unknown,
  source: string | null,
): ErrorLocation | undefined => {
  if (typeof error === "object" && error !== null) {
    const { file, line, column } = error as Record<string, unknown>;
    if (typeof line === "number") {
      const at = typeof file === "string" ? file : source;
      if (at) {
        return {
          file: at,
          line,
          column: typeof column === "number" ? column : 1,
        };
      }
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  const match = /^\s*(\d+):(\d+)\b/m.exec(message);
  return match && source
    ? { file: source, line: Number(match[1]), column: Number(match[2]) }
    : undefined;
};
