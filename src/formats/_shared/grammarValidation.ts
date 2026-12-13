/**
 * Chevrotain validates a grammar (ambiguities, left recursion, token
 * definitions) every time a parser or lexer is constructed — about 28 ms
 * of the Structurizr parser's start-up on each CLI run. The grammars only
 * change with the code, so the checks run under the test suite (vitest
 * sets `VITEST`) and on request (`AACT_VALIDATE_GRAMMAR=1`), and are
 * skipped otherwise, as chevrotain's initialization-performance guide
 * suggests.
 */
export const skipGrammarValidations =
  process.env.VITEST === undefined && process.env.AACT_VALIDATE_GRAMMAR !== "1";
