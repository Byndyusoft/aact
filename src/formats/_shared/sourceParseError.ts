/**
 * A loader's syntax error, with the position of the first error as
 * fields so the CLI can put it in the diagnostic's `context` rather than
 * only in the message text. `YamlParseError` has the same shape.
 */
export class SourceParseError extends Error {
  readonly file: string;
  readonly line: number | undefined;
  readonly column: number | undefined;

  constructor(
    message: string,
    at: { file: string; line?: number; column?: number },
  ) {
    super(message);
    this.name = "SourceParseError";
    this.file = at.file;
    this.line = at.line;
    this.column = at.column;
  }
}
