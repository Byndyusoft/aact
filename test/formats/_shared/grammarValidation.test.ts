import { skipGrammarValidations } from "../../../src/formats/_shared/grammarValidation";
import { c4PumlParser } from "../../../src/formats/plantuml/parser/parser";
import { C4PumlLexer } from "../../../src/formats/plantuml/parser/tokens";
import { parserInstance } from "../../../src/formats/structurizr/parser/parser";
import { StructurizrLexer } from "../../../src/formats/structurizr/parser/tokens";

// The CLI skips chevrotain's grammar checks at start-up; the test suite
// is where they run. Constructing an invalid grammar throws, so the
// imports above already fail the run on a broken grammar.
describe("grammar validation", () => {
  it("runs under the test suite", () => {
    expect(skipGrammarValidations).toBe(false);
  });

  it("finds no lexer definition errors in either grammar", () => {
    expect(C4PumlLexer.lexerDefinitionErrors).toEqual([]);
    expect(StructurizrLexer.lexerDefinitionErrors).toEqual([]);
  });

  it("constructs both parsers", () => {
    expect(c4PumlParser).toBeDefined();
    expect(parserInstance).toBeDefined();
  });
});
