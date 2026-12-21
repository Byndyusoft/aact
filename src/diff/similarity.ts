/**
 * Multi-feature similarity scoring for the rename detector. Replaces
 * the older `0.5 · max(label, name) + 0.5 · jaccard(relations)` formula
 * with a weighted combination of eight signals.
 *
 * Weights are hand-picked from EMF Compare / SiDiff conventions plus
 * domain experience on C4 graphs — see the WHY column below. Tunable
 * via `SimilarityWeights` (PR-time experiments) but not exposed in
 * `DiffOptions` to keep the public contract small. If a real user
 * wants to tune, we add a config surface then.
 *
 * | Weight        | Default | Why                                                                                                                                       |
 * | ------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
 * | `name`        | 0.20    | Identity: the better of name and label similarity (containment-aware, so `api` → `apiV2` and `db` → `customerDb` still anchor).          |
 * | `label`       | 0.10    | Human-facing name; often correlates with `name`. Secondary signal — labels routinely tweak during refactor.                               |
 * | `technology`  | 0.15    | Highly distinctive. `"Spring Boot"` rarely changes during rename — a hard-match is strong evidence "this IS the same thing".              |
 * | `external`    | 0.05    | Rarely toggled; mismatch is strong (internal service ≠ external partner) but contributes little when both equal.                          |
 * | `tags`        | 0.10    | Domain-specific signal. Some models tag heavily, some never. Jaccard over both gives partial credit for tag overlap.                      |
 * | `relations`   | 0.20    | Structural neighborhood — for an unrenamed element, every outgoing relation stays the same. Jaccard over `.to` names (after rename remap when caller supplies one). |
 * | `description` | 0.10    | Free-text description equality. Drops to 0 when prose was rewritten; sits at 1 when preserved verbatim. Cheap discriminator on clean renames where description survives the identifier change. |
 * | `properties`  | 0.10    | Jaccard over `key=value` tokens. Catches Structurizr-style `group` membership and `perspective.<name>` continuity — the same logical element keeps its group/perspective set even when name/label drift. |
 *
 * **Absent evidence carries no weight.** A field that is empty on both
 * sides (no technology, no tags, no outgoing relations, no description,
 * no properties) says nothing about whether the two elements are the
 * same thing, so it is dropped from both the numerator and the
 * denominator instead of scoring a "perfect match". Without this, two
 * unrelated sparse elements that merely share a technology started at
 * ~0.7 — above the default threshold — before their names were even
 * compared.
 *
 * **Identity floor.** A rename keeps *something* recognisable: the
 * name or the label. Pairs whose names and labels are both unrelated
 * (best similarity below `MIN_IDENTITY_SIMILARITY`, and neither
 * contains the other) score `0` regardless of the other signals.
 *
 * `kind` is NOT a weighted feature — it's a hard gate: cross-kind
 * scores `Number.POSITIVE_INFINITY` cost (forbidden). When the
 * caller opts into `relaxKindFamilies`, within-family kind mismatches
 * (`Container` ↔ `ContainerDb`) drop to a soft penalty instead.
 *
 * The design lesson behind including every available Model field:
 * **don't ignore signal that's already there**. Excluding `description`
 * and `properties` (the original v3 design) left borderline-confidence
 * renames (`db ↔ customerDb`) in the LOW band even when the
 * description and properties were verbatim-identical. Low weights
 * (0.10 each) capture preservation when present without overwhelming
 * the score when refactor legitimately rewrote them.
 */

import type { Boundary, Element } from "../model";
import { meaningfulTags } from "../model";

export interface SimilarityWeights {
  readonly name: number;
  readonly label: number;
  readonly technology: number;
  readonly external: number;
  readonly tags: number;
  readonly relations: number;
  readonly description: number;
  readonly properties: number;
}

export const DEFAULT_ELEMENT_WEIGHTS: SimilarityWeights = {
  name: 0.2,
  label: 0.1,
  technology: 0.15,
  external: 0.05,
  tags: 0.1,
  relations: 0.2,
  description: 0.1,
  properties: 0.1,
};

/**
 * Boundaries don't carry technology / external / outgoing relations,
 * so we redistribute those weight slots onto the remaining features.
 * Containment (elementNames / boundaryNames) takes the relations slot.
 */
export interface BoundarySimilarityWeights {
  readonly name: number;
  readonly label: number;
  readonly description: number;
  readonly tags: number;
  readonly elementNames: number;
  readonly boundaryNames: number;
  readonly properties: number;
}

export const DEFAULT_BOUNDARY_WEIGHTS: BoundarySimilarityWeights = {
  name: 0.25,
  label: 0.2,
  description: 0.05,
  tags: 0.1,
  elementNames: 0.25,
  boundaryNames: 0.1,
  properties: 0.05,
};

/**
 * Two elements within the same C4 "kind family" (Container ↔
 * ContainerDb ↔ ContainerQueue, Component ↔ ComponentDb ↔
 * ComponentQueue) — semantically the same level, often a
 * cross-format inference artefact rather than a real refactor.
 */
const CONTAINER_FAMILY = new Set<string>([
  "Container",
  "ContainerDb",
  "ContainerQueue",
]);
const COMPONENT_FAMILY = new Set<string>([
  "Component",
  "ComponentDb",
  "ComponentQueue",
]);

const sameKindFamily = (a: string, b: string): boolean => {
  if (a === b) return true;
  if (CONTAINER_FAMILY.has(a) && CONTAINER_FAMILY.has(b)) return true;
  if (COMPONENT_FAMILY.has(a) && COMPONENT_FAMILY.has(b)) return true;
  return false;
};

// ─── String similarity (Levenshtein-based, length-normalised) ─────────

// Scratch rows reused across calls: rename detection scores every
// removed × added pair, so per-call allocation dominated the profile.
let rowA = new Int32Array(64);
let rowB = new Int32Array(64);
let codesB = new Int32Array(64);

const levenshtein = (a: string, b: string): number => {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const width = b.length + 1;
  if (rowA.length < width) {
    rowA = new Int32Array(width * 2);
    rowB = new Int32Array(width * 2);
    codesB = new Int32Array(width * 2);
  }
  // `codePointAt` per code-unit index — the comparison the algorithm
  // has always used, kept so scores stay identical.
  for (let j = 0; j < b.length; j++) codesB[j] = b.codePointAt(j) ?? 0;
  let prev = rowA;
  let curr = rowB;
  for (let j = 0; j < width; j++) prev[j] = j;
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const aChar = a.codePointAt(i - 1);
    for (let j = 1; j < width; j++) {
      const cost = aChar === codesB[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[b.length];
};

export const stringSimilarity = (a: string, b: string): number => {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  return 1 - levenshtein(a, b) / maxLen;
};

/**
 * Lowercase, alphanumeric-only form used by the identity floor so
 * spelling transforms (`order-db` / `orderDb` / `Order DB`) still
 * count as the same identifier.
 */
const normalizedCache = new Map<string, string>();
/** Bound on `normalizedCache`, so a long-lived host (`aact view`) can't grow it unbounded. */
const NORMALIZED_CACHE_LIMIT = 50_000;

export const normalizeIdentifier = (s: string): string => {
  const cached = normalizedCache.get(s);
  if (cached !== undefined) return cached;
  const normalized = s.toLowerCase().replaceAll(/[^\p{L}\p{N}]/gu, "");
  if (normalizedCache.size >= NORMALIZED_CACHE_LIMIT) normalizedCache.clear();
  normalizedCache.set(s, normalized);
  return normalized;
};

/**
 * Minimum name-or-label similarity a pair needs before it can be a
 * rename at all. Below it the pair scores `0`.
 */
export const MIN_IDENTITY_SIMILARITY = 0.4;

/**
 * Identifier similarity: the best of raw Levenshtein similarity,
 * Levenshtein over the normalised forms, and a containment score for
 * the common "extend the identifier" refactor (`db` → `customerDb`,
 * `API` → `Customer API`) — which plain edit distance punishes as
 * mostly-different. Containment scores `0.5 + 0.5 · shorter/longer`:
 * always a partial match, never a full one.
 */
export const identifierSimilarity = (a: string, b: string): number => {
  const na = normalizeIdentifier(a);
  const nb = normalizeIdentifier(b);
  let best = Math.max(stringSimilarity(a, b), stringSimilarity(na, nb));
  if (na.length > 0 && nb.length > 0 && (na.includes(nb) || nb.includes(na))) {
    const ratio =
      Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    best = Math.max(best, 0.5 + 0.5 * ratio);
  }
  return best;
};

const identitySimilarity = (
  a: { readonly name: string; readonly label: string },
  b: { readonly name: string; readonly label: string },
): number =>
  Math.max(
    identifierSimilarity(a.name, b.name),
    identifierSimilarity(a.label, b.label),
  );

/** A weighted signal; `undefined` similarity = no evidence (empty on both sides). */
type Signal = readonly [weight: number, similarity: number | undefined];

const weightedMean = (signals: readonly Signal[]): number => {
  let total = 0;
  let score = 0;
  for (const [weight, sim] of signals) {
    if (sim === undefined) continue;
    total += weight;
    score += weight * sim;
  }
  return total === 0 ? 0 : score / total;
};

/** String similarity, or `undefined` when both sides are empty. */
const textSignal = (a: string, b: string): number | undefined =>
  a.length === 0 && b.length === 0 ? undefined : stringSimilarity(a, b);

/** Technology equality, or `undefined` when neither side declares one. */
const techSignal = (a = "", b = ""): number | undefined => {
  if (a.length === 0 && b.length === 0) return undefined;
  return a === b ? 1 : 0;
};

/** Identifier similarity, or `undefined` when both sides are empty. */
const identifierSignal = (a: string, b: string): number | undefined =>
  a.length === 0 && b.length === 0 ? undefined : identifierSimilarity(a, b);

// ─── Jaccard for string sets ─────────────────────────────────────────

/** Jaccard index, or `undefined` when both sets are empty (no evidence). */
const jaccard = (
  a: readonly string[],
  b: readonly string[],
): number | undefined => {
  if (a.length === 0 && b.length === 0) return undefined;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const x of setA) if (setB.has(x)) intersection++;
  return intersection / (setA.size + setB.size - intersection);
};

/**
 * Properties similarity — Jaccard over `key=value` tokens. Both-empty
 * is no evidence (`undefined`), preserved-pair as a strong match, mismatched-value
 * as a partial signal weighted by overlap.
 *
 * The `key=value` tokenisation means `{ group: "ops" }` vs
 * `{ group: "platform" }` shares zero tokens — they're different
 * properties even though they share the same key. This is the right
 * call for our use case: `group` membership is a real architectural
 * signal, and matching on the key alone would erase that.
 */
const propertiesSimilarity = (
  a: Readonly<Record<string, string>> | undefined,
  b: Readonly<Record<string, string>> | undefined,
): number | undefined =>
  jaccard(
    Object.entries(a ?? {}).map(([k, v]) => `${k}=${v}`),
    Object.entries(b ?? {}).map(([k, v]) => `${k}=${v}`),
  );

// ─── Element similarity ──────────────────────────────────────────────

/**
 * Element similarity, gated by kind. Returns `0` when the two
 * elements have different kinds and `relaxKindFamilies` is `false`
 * (the default — the caller wraps this into a `Number.POSITIVE_INFINITY`
 * cost for Hungarian). When `relaxKindFamilies` is set, within-family
 * kind transitions get a soft 0.85× multiplier on the final score.
 *
 * `renameMap` rewrites baseline-side relation targets to current-side
 * names so chain renames feed back into similarity scoring. Empty map
 * means "no rename context yet" — first iteration.
 */
export const elementSimilarity = (
  a: Element,
  b: Element,
  options: {
    readonly weights?: SimilarityWeights;
    readonly relaxKindFamilies?: boolean;
    readonly renameMap?: ReadonlyMap<string, string>;
  } = {},
): number => {
  const weights = options.weights ?? DEFAULT_ELEMENT_WEIGHTS;
  let kindPenalty = 1;
  if (a.kind !== b.kind) {
    if (!options.relaxKindFamilies) return 0;
    if (!sameKindFamily(a.kind, b.kind)) return 0;
    kindPenalty = 0.85;
  }

  const identity = identitySimilarity(a, b);
  if (identity < MIN_IDENTITY_SIMILARITY) return 0;

  const renameMap = options.renameMap;
  const remappedTargets = renameMap
    ? a.relations.map((r) => renameMap.get(r.to) ?? r.to)
    : a.relations.map((r) => r.to);

  const score = weightedMean([
    // The name slot scores the element's identity — the better of the
    // name and the label — so a pure identifier change that keeps the
    // display label (`x` → `y`, both "Orders") is not punished for the
    // one field a rename is guaranteed to change.
    [weights.name, identity],
    [weights.label, identifierSignal(a.label, b.label)],
    [weights.technology, techSignal(a.technology, b.technology)],
    [weights.external, a.external === b.external ? 1 : 0],
    [weights.tags, jaccard(meaningfulTags(a.tags), meaningfulTags(b.tags))],
    [
      weights.relations,
      jaccard(
        remappedTargets,
        b.relations.map((r) => r.to),
      ),
    ],
    [weights.description, textSignal(a.description, b.description)],
    [weights.properties, propertiesSimilarity(a.properties, b.properties)],
  ]);

  return score * kindPenalty;
};

// ─── Boundary similarity ─────────────────────────────────────────────

export const boundarySimilarity = (
  a: Boundary,
  b: Boundary,
  options: {
    readonly weights?: BoundarySimilarityWeights;
    readonly renameMap?: ReadonlyMap<string, string>;
  } = {},
): number => {
  const weights = options.weights ?? DEFAULT_BOUNDARY_WEIGHTS;
  if (a.kind !== b.kind) return 0; // hard gate

  const renameMap = options.renameMap;
  const remappedElems = renameMap
    ? a.elementNames.map((n) => renameMap.get(n) ?? n)
    : a.elementNames;
  const remappedBoundaries = renameMap
    ? a.boundaryNames.map((n) => renameMap.get(n) ?? n)
    : a.boundaryNames;

  if (identitySimilarity(a, b) < MIN_IDENTITY_SIMILARITY) return 0;

  return weightedMean([
    [weights.name, identifierSimilarity(a.name, b.name)],
    [weights.label, identifierSignal(a.label, b.label)],
    [weights.description, textSignal(a.description ?? "", b.description ?? "")],
    [weights.tags, jaccard(meaningfulTags(a.tags), meaningfulTags(b.tags))],
    [weights.elementNames, jaccard(remappedElems, b.elementNames)],
    [weights.boundaryNames, jaccard(remappedBoundaries, b.boundaryNames)],
    [weights.properties, propertiesSimilarity(a.properties, b.properties)],
  ]);
};
