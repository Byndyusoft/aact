/** Innermost `${NAME<op>word}`; `word` holds no further `${…}`. */
const VAR_RE = /\$\{(\w+)(:?[-?+])([^${}]*)\}/gu;

/**
 * Compose variable interpolation with nothing set in the environment:
 * `${V:-x}` → `x`, `${V:?msg}` → `${V}`, `${V:+x}` → empty. A variable
 * without a default stays as `${V}` — its value is not in the file.
 */
export const interpolate = (input: string): string => {
  let current = input;
  for (;;) {
    const next = current.replaceAll(
      VAR_RE,
      (_, name: string, operator: string, word: string) => {
        if (operator.endsWith("-")) return word;
        return operator.endsWith("?") ? `\0${name}\0` : "";
      },
    );
    if (next === current) break;
    current = next;
  }
  return current.replaceAll(/\0(\w+)\0/gu, (_, name: string) => `\${${name}}`);
};
