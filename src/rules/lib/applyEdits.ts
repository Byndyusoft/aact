import type { SourceLocation } from "../../model";
import type { SourceEdit } from "../types";

/**
 * Where the edit's affected source range lives. `replace`/`remove`
 * report their `range`, the two insert kinds their `anchor`.
 * Exposed because CLI / diagnostic consumers need to format the
 * location uniformly without re-matching the discriminant.
 */
export const editLocation = (e: SourceEdit): SourceLocation =>
  "range" in e ? e.range : e.anchor;

/**
 * Pure string splicer for `SourceEdit`s. Edits carry `SourceLocation`
 * source ranges — UTF-16 code-unit offsets, matching JS string
 * semantics (loaders populate them on every Element / Boundary /
 * Relation), so the applier never has to match text patterns or guess
 * which line is meant. Three rules:
 *
 *   1. Edits are applied in *reverse* offset order. That way splicing
 *      earlier offsets never shifts the coordinates of later edits —
 *      the same pattern LSP / VS Code's `TextDocumentEdit` uses.
 *   2. Two edits whose touched ranges overlap conflict. The applier
 *      keeps the first one (in input order) and reports the
 *      subsequent ones as `conflicts` — the CLI surfaces them as
 *      warnings instead of silently dropping a partial edit.
 *   3. Insertion (`insert-after` / `insert-before`) is just a splice
 *      at a single offset with zero-width "range". `content` is
 *      written verbatim — rules emit the newline + indentation they
 *      want; the applier does not interpret formatting.
 *   4. A `remove` whose range is the only thing on its line(s) takes the
 *      whole line with it — indentation and line break included — so
 *      deleting a statement doesn't leave a blank line behind.
 *
 * Returns the new content plus structured metadata. The CLI uses
 * `applied` to count successful fixes and `conflicts` to emit
 * diagnostics; library consumers can do the same. The function is
 * agnostic to source format — it works on PUML, Structurizr DSL,
 * Kubernetes YAML, or any other source string the offsets index into.
 */
export interface ApplyEditsResult {
  readonly content: string;
  readonly applied: readonly SourceEdit[];
  readonly conflicts: readonly EditConflict[];
}

export interface EditConflict {
  readonly skipped: SourceEdit;
  readonly conflictsWith: SourceEdit;
}

interface NormalizedEdit {
  readonly edit: SourceEdit;
  readonly start: number;
  readonly end: number;
  readonly content: string;
}

/**
 * `[start, end)` widened to whole lines — leading indentation through the
 * line break — when nothing but whitespace shares those lines with it.
 * Otherwise the range as given.
 */
const wholeLines = (
  source: string,
  start: number,
  end: number,
): { readonly start: number; readonly end: number } => {
  const lineStart = source.lastIndexOf("\n", start - 1) + 1;
  if (source.slice(lineStart, start).trim() !== "") return { start, end };
  const newline = source.indexOf("\n", end);
  const lineEnd = newline === -1 ? source.length : newline + 1;
  if (source.slice(end, lineEnd).trim() !== "") return { start, end };
  return { start: lineStart, end: lineEnd };
};

const normalize = (source: string, edit: SourceEdit): NormalizedEdit => {
  switch (edit.kind) {
    case "replace": {
      return {
        edit,
        start: edit.range.start.offset,
        end: edit.range.end.offset,
        content: edit.content,
      };
    }
    case "remove": {
      return {
        edit,
        ...wholeLines(source, edit.range.start.offset, edit.range.end.offset),
        content: "",
      };
    }
    case "insert-after": {
      return {
        edit,
        start: edit.anchor.end.offset,
        end: edit.anchor.end.offset,
        content: edit.content,
      };
    }
    case "insert-before": {
      return {
        edit,
        start: edit.anchor.start.offset,
        end: edit.anchor.start.offset,
        content: edit.content,
      };
    }
  }
};

const overlaps = (a: NormalizedEdit, b: NormalizedEdit): boolean => {
  // Range edits overlap when their half-open intervals intersect.
  // Pure insertions (zero-width) at the same offset also count as
  // conflicts — applying both would have order-dependent results
  // that the rule author didn't ask for.
  if (a.start === a.end && b.start === b.end) return a.start === b.start;
  return a.start < b.end && b.start < a.end;
};

export const applyEdits = (
  source: string,
  edits: readonly SourceEdit[],
): ApplyEditsResult => {
  const normalized = edits.map((edit) => normalize(source, edit));

  // Conflict detection runs against input order (first edit wins).
  // We track which normalized edits actually get applied so we can
  // splice in reverse-offset order independently of the input order.
  const accepted: NormalizedEdit[] = [];
  const conflicts: EditConflict[] = [];
  for (const candidate of normalized) {
    const clashing = accepted.find((acc) => overlaps(acc, candidate));
    if (clashing) {
      conflicts.push({
        skipped: candidate.edit,
        conflictsWith: clashing.edit,
      });
      continue;
    }
    accepted.push(candidate);
  }

  // Reverse offset order keeps earlier slices stable while we splice
  // later parts of the string. Ties break on end-offset (longer range
  // first) so an `insert-after` colocated with the end of a `replace`
  // lands on the *original* offset, not the post-replace one.
  const ordered = [...accepted].toSorted((a, b) => {
    if (b.start !== a.start) return b.start - a.start;
    return b.end - a.end;
  });

  let content = source;
  for (const n of ordered) {
    content = content.slice(0, n.start) + n.content + content.slice(n.end);
  }

  return {
    content,
    applied: accepted.map((n) => n.edit),
    conflicts,
  };
};

/** Edits that only make sense together — one `FixResult`'s worth. */
export interface EditGroup {
  readonly edits: readonly SourceEdit[];
  /**
   * Indexes of earlier groups this one relies on (it shares edits with
   * them that were deduplicated away). Rejected when any of them is.
   */
  readonly requires?: readonly number[];
}

export type EditGroupRejection =
  | {
      readonly group: number;
      readonly reason: "overlap";
      readonly skipped: SourceEdit;
      readonly conflictsWith: SourceEdit;
      /** The accepted group holding `conflictsWith`; the group itself for an internal overlap. */
      readonly conflictsWithGroup: number;
    }
  | {
      readonly group: number;
      readonly reason: "requires";
      readonly requiredGroup: number;
    };

/**
 * Choose which groups of edits to apply, all-or-nothing per group: a
 * group lands only if none of its edits overlaps an edit of a group
 * accepted before it (input order wins) or another edit of its own.
 * Applying part of a group — half of a fix — leaves the source in a
 * state no rule asked for, so a clashing group is dropped whole.
 * `sourceOf` returns the text of an edit's file (removals widen to whole
 * lines, which depends on the text).
 */
export const selectEditGroups = (
  groups: readonly EditGroup[],
  sourceOf: (file: string) => string,
): {
  readonly accepted: readonly number[];
  readonly rejected: readonly EditGroupRejection[];
} => {
  const taken: { readonly n: NormalizedEdit; readonly group: number }[] = [];
  const acceptedSet = new Set<number>();
  const rejected: EditGroupRejection[] = [];
  const fileOf = (edit: SourceEdit): string => editLocation(edit).file;

  groups.forEach((group, index) => {
    const missing = group.requires?.find((r) => !acceptedSet.has(r));
    if (missing !== undefined) {
      rejected.push({
        group: index,
        reason: "requires",
        requiredGroup: missing,
      });
      return;
    }
    const mine: NormalizedEdit[] = [];
    for (const edit of group.edits) {
      const n = normalize(sourceOf(fileOf(edit)), edit);
      const sameFile = (other: NormalizedEdit): boolean =>
        fileOf(other.edit) === fileOf(edit) && overlaps(other, n);
      const own = mine.find(sameFile);
      const other = own ? undefined : taken.find((t) => sameFile(t.n));
      if (own || other) {
        rejected.push({
          group: index,
          reason: "overlap",
          skipped: edit,
          conflictsWith: (own ?? other!.n).edit,
          conflictsWithGroup: own ? index : other!.group,
        });
        return;
      }
      mine.push(n);
    }
    for (const n of mine) taken.push({ n, group: index });
    acceptedSet.add(index);
  });

  return {
    accepted: groups.map((_, i) => i).filter((i) => acceptedSet.has(i)),
    rejected,
  };
};
