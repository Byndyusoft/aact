import type { SourceSpan } from "../../formats/types";
import type { SourceLocation } from "../../model";

/**
 * Where a position stands in the text as the loader read it, with included
 * files in place. `undefined` for a file the loader didn't report.
 */
export type ReadingOrder = (file: string, offset: number) => number | undefined;

export const createReadingOrder = (
  spans: readonly SourceSpan[],
): ReadingOrder => {
  const byFile = new Map<string, { span: SourceSpan; at: number }[]>();
  let at = 0;
  for (const span of spans) {
    const list = byFile.get(span.file) ?? [];
    list.push({ span, at });
    byFile.set(span.file, list);
    at += span.end - span.start + 1;
  }
  return (file, offset) => {
    const found = byFile
      .get(file)
      ?.find(({ span }) => span.start <= offset && offset <= span.end);
    return found && found.at + offset - found.span.start;
  };
};

interface Range {
  readonly start: number;
  readonly end: number;
}

/** Both ranges on one scale, or `undefined` when they can't be compared. */
const comparable = (
  a: SourceLocation,
  b: SourceLocation,
  order: ReadingOrder | undefined,
): readonly [Range, Range] | undefined => {
  if (a.file === b.file) {
    return [
      { start: a.start.offset, end: a.end.offset },
      { start: b.start.offset, end: b.end.offset },
    ];
  }
  const place = (loc: SourceLocation): Range | undefined => {
    const start = order?.(loc.file, loc.start.offset);
    // The end is exclusive; its last character is what lies in the span.
    const last = order?.(loc.file, Math.max(0, loc.end.offset - 1));
    return start === undefined || last === undefined
      ? undefined
      : { start, end: last + 1 };
  };
  const first = place(a);
  const second = place(b);
  return first && second && [first, second];
};

/** `a` ends before `b` starts. */
export const isBefore = (
  a: SourceLocation,
  b: SourceLocation,
  order?: ReadingOrder,
): boolean => {
  const pair = comparable(a, b, order);
  return pair !== undefined && pair[0].end <= pair[1].start;
};

/** `inner` lies inside `outer`, possibly in a file included there. */
export const isWithin = (
  inner: SourceLocation,
  outer: SourceLocation,
  order?: ReadingOrder,
): boolean => {
  const pair = comparable(inner, outer, order);
  return (
    pair !== undefined &&
    pair[0].start >= pair[1].start &&
    pair[0].end <= pair[1].end
  );
};
