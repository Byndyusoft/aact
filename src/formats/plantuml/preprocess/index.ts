import type { SourceLocation } from "../../../model";
import type { ExpandedSource, IncludePiece } from "../../_shared/includeMap";
import { joinPieces, positionAtPiece } from "../../_shared/includeMap";
import type { PreParseIssue } from "../parser/preParse";
import {
  isC4MacroName,
  stripBlockComments,
  unterminatedBlockComment,
} from "../parser/preParse";
import type { Statement } from "./blocks";
import { parseBlocks, UnbalancedBlockError } from "./blocks";
import type { Sink } from "./run";
import { ExpansionLimitError, Preprocessor } from "./run";
import { closingIndex } from "./scan";

/**
 * Runs the PlantUML preprocessor over a source whose includes are already
 * inlined: variables, `!define`, procedures, functions, conditions and
 * loops, the way `plantuml -preproc` does. C4 macros are left as calls.
 *
 * Every piece of the result knows the source range it came from, so
 * locations still point into the user's files; text made by a macro or a
 * loop is marked `generated`, which keeps `--fix` off it.
 */

/** Directives worth running, `!include` and `!theme` alone are not; or a
 *  call of a library helper. */
const NEEDS_RUN_RE =
  /^[ \t]*(?:!\s*(?:(?!include|theme|import|pragma)[\p{L}_]|[$%])|\$get(?:Rel|ElementLine)\()/mu;

const MAX_JOINED_LINES = 500;

/** A line the statement continues past: an open call or JSON literal, or
 *  a directive ending in `\`. */
const continues = (text: string, directive: boolean): boolean => {
  if (directive && /\\[ \t]*\r?\n$/u.test(text)) return true;
  const open = directive
    ? /=\s*([[{])/u.exec(text)
    : /^[ \t]*[$%]?[\p{L}_][\p{L}\p{N}_]*[ \t]*(\()/u.exec(text);
  return (
    open !== null && closingIndex(text, open.index + open[0].length - 1) === -1
  );
};

/** Source text split into statements; line breaks stay with them. */
const splitStatements = (text: string): Statement[] => {
  const lines = text.split(/(?<=\n)/u);
  const statements: Statement[] = [];
  let at = 0;
  let i = 0;
  while (i < lines.length) {
    let joined = lines[i];
    let count = 1;
    const directive = joined.trimStart().startsWith("!");
    while (
      count < MAX_JOINED_LINES &&
      i + count < lines.length &&
      continues(joined, directive) &&
      !/^[ \t]*[!@]/u.test(lines[i + count])
    ) {
      joined += lines[i + count];
      count++;
    }
    // A call that never closes stays one line: the parser reports it.
    if (count > 1 && continues(joined, directive)) {
      joined = lines[i];
      count = 1;
    }
    statements.push({
      text: directive ? joined.replaceAll(/\\[ \t]*\r?\n/gu, " ") : joined,
      at,
    });
    for (const line of lines.slice(i, i + count)) at += line.length;
    i += count;
  }
  return statements;
};

/** Pieces of `source` covering `[at, at + text.length)`, copied as is. */
const copyPieces = (
  source: ExpandedSource,
  text: string,
  at: number,
  generated: boolean,
): IncludePiece[] => {
  const out: IncludePiece[] = [];
  let done = 0;
  while (done < text.length) {
    const origin = positionAtPiece(source, at + done);
    if (!origin) break;
    const chunk = text.slice(done, done + origin.available);
    out.push({
      text: chunk,
      ...(origin.file === undefined
        ? {}
        : {
            file: origin.file,
            offset: origin.offset,
            line: origin.line,
            col: origin.col,
          }),
      ...(generated ? { generated } : {}),
    });
    done += chunk.length;
  }
  return out;
};

export interface PreprocessResult {
  readonly source: ExpandedSource;
  /** Ranges are offsets into the source that was passed in. */
  readonly issues: readonly PreParseIssue[];
  /** Macros whose calls are still in the text. */
  readonly unexpanded: ReadonlySet<string>;
  /** Offsets of the statements that were run, in the passed-in source. */
  readonly reached: (at: number) => boolean;
}

export const preprocess = (
  source: ExpandedSource,
  file: string,
  /** Targets of `!include` lines that are not in the text any more. */
  unread: readonly string[] = [],
): PreprocessResult => {
  const untouched = (issues: readonly PreParseIssue[]): PreprocessResult => ({
    source,
    issues,
    unexpanded: new Set(),
    reached: () => true,
  });
  if (
    !NEEDS_RUN_RE.test(source.text) ||
    unterminatedBlockComment(source.text) !== undefined
  ) {
    return untouched([]);
  }
  const masked = stripBlockComments(source.text);
  const end = /^[ \t]*@enduml\b.*$/mu.exec(masked);
  const cut = end ? end.index : masked.length;

  const issues: PreParseIssue[] = [];
  const reached = new Set<number>();
  const pieces: IncludePiece[] = [];
  const sink: Sink = {
    copy: (text, at, generated) => {
      for (const piece of copyPieces(source, text, at, generated)) {
        pieces.push(piece);
      }
    },
    put: (text, at, to, generated) => {
      const start = positionAtPiece(source, at);
      const last = positionAtPiece(source, Math.max(at, to - 1));
      pieces.push({
        text,
        file: start?.file,
        offset: start?.offset,
        line: start?.line,
        col: start?.col,
        ...(last?.offset === undefined
          ? {}
          : {
              end: {
                offset: last.offset + 1,
                line: last.line ?? 1,
                col: (last.col ?? 1) + 1,
              },
            }),
        ...(generated ? { generated } : {}),
      });
    },
  };
  const runner = new Preprocessor({
    sink,
    isC4Macro: isC4MacroName,
    includes: [
      ...unread,
      ...[
        ...masked.slice(0, cut).matchAll(/^[ \t]*!include\w*[ \t]+(\S.*)$/gmu),
      ].map((match) => match[1]),
    ],
    reached: (statement) => reached.add(statement.at),
    note: (message, statement) => {
      issues.push(noteAt(message, statement, file));
    },
  });
  try {
    runner.run(parseBlocks(splitStatements(masked.slice(0, cut))));
  } catch (error) {
    if (error instanceof UnbalancedBlockError) return untouched([]);
    if (!(error instanceof ExpansionLimitError || error instanceof RangeError))
      throw error;
    return untouched([
      noteAt(
        "Preprocessor expansion was stopped: a loop or a macro does not end. Macros and loops were left unexpanded.",
        { text: masked.slice(0, cut), at: 0 },
        file,
      ),
    ]);
  }
  // Later diagrams are not linted; their directives would only add noise.
  sink.copy(
    masked
      .slice(cut)
      .replaceAll(/^[ \t]*!.*$/gmu, (l) => l.replaceAll(/./gu, " ")),
    cut,
    false,
  );
  return {
    source: joinPieces(file, pieces),
    issues: dedupe(issues),
    unexpanded: runner.unexpanded,
    reached: (at) => reached.has(at),
  };
};

/** Offsets only: the caller maps them back through the include map. */
const noteAt = (
  message: string,
  statement: Statement,
  file: string,
): PreParseIssue => {
  const at = (offset: number): SourceLocation["start"] => ({
    line: 1,
    col: 1,
    offset,
  });
  return {
    kind: "info",
    category: "preprocessor",
    message,
    range: {
      file,
      start: at(statement.at),
      end: at(statement.at + statement.text.trimEnd().length),
    },
  };
};

/** One note per statement, however often it ran. */
const dedupe = (issues: readonly PreParseIssue[]): PreParseIssue[] => {
  const seen = new Map<string, PreParseIssue>();
  for (const issue of issues) {
    seen.set(`${issue.range.start.offset}:${issue.message}`, issue);
  }
  return [...seen.values()];
};
