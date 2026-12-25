/**
 * The C4-PlantUML macros aact reads and their parameters, in the order of
 * `C4_Context.puml`, `C4_Container.puml`, `C4_Component.puml`, `C4.puml`
 * and `C4_Dynamic.puml`.
 */

const CONTEXT = "alias label descr sprite tags link type baseShape".split(" ");
const CONTAINER = "alias label techn descr sprite tags link baseShape".split(
  " ",
);
const BOUNDARY = "alias label tags link descr".split(" ");
const GENERIC_BOUNDARY = "alias label type tags link descr".split(" ");
const RELATION = "from to label techn descr sprite tags link".split(" ");

const VARIANTS = ["", "Db", "Queue"];
const DIRECTIONS = "D Down U Up L Left R Right".split(" ");
const ONE_WAY = [
  "",
  "_Neighbor",
  "_Back",
  "_Back_Neighbor",
  ...DIRECTIONS.map((d) => `_${d}`),
];

const withExt = (names: readonly string[]): string[] =>
  names.flatMap((name) => [name, `${name}_Ext`]);

const named = (
  names: readonly string[],
  params: readonly string[],
): [string, readonly string[]][] => names.map((name) => [name, params]);

const ELEMENTS = [
  ...named(withExt(["Person", ...VARIANTS.map((v) => `System${v}`)]), CONTEXT),
  ...named(
    withExt(VARIANTS.flatMap((v) => [`Container${v}`, `Component${v}`])),
    CONTAINER,
  ),
];
const BOUNDARIES = [
  ...named(
    ["System_Boundary", "Container_Boundary", "Enterprise_Boundary"],
    BOUNDARY,
  ),
  ...named(["Boundary"], GENERIC_BOUNDARY),
];
const RELATIONS = [
  // `C4_Dynamic` adds `$index`, `C4_Sequence` `$rel` after it.
  ...named(
    [
      ...ONE_WAY.map((v) => `Rel${v}`),
      ...["D", "U", "L", "R"].map((d) => `Rel_Back_${d}`),
    ],
    [...RELATION, "index", "rel"],
  ),
  ...named(
    ["", "_Neighbor", ...DIRECTIONS.map((d) => `_${d}`)].map(
      (v) => `BiRel${v}`,
    ),
    RELATION,
  ),
  ...named(
    ONE_WAY.map((v) => `RelIndex${v}`),
    ["e_index", ...RELATION],
  ),
];

const PARAMS: ReadonlyMap<string, readonly string[]> = new Map([
  ...ELEMENTS,
  ...BOUNDARIES,
  ...RELATIONS,
]);

export const macroParams = (name: string): readonly string[] =>
  PARAMS.get(name) ?? [];

/** Alternatives of a regex; the caller ends the name. */
const alternatives = (macros: readonly (readonly [string, unknown])[]) =>
  `(?:${macros.map(([name]) => name).join("|")})`;

export const C4_ELEMENT_NAME = alternatives(ELEMENTS);
export const C4_BOUNDARY_NAME = alternatives(BOUNDARIES);
/** The generic `Rel_` has its arrow last and no list of its own. */
export const C4_RELATION_NAME = `(?:Rel_|${alternatives(RELATIONS)})`;
export const C4_LAYOUT_NAME = `Lay_(?:Distance|${DIRECTIONS.join("|")})`;

/** The columns of `AddProperty`. */
export const PROPERTY_PARAMS = ["col1", "col2", "col3", "col4"];

/**
 * Which argument each parameter gets. As in PlantUML, named arguments take
 * theirs first, wherever they stand, and the positional ones fill what is
 * left in order. A name the macro does not have is kept.
 */
export const bindArguments = <T>(
  params: readonly string[],
  positionals: readonly T[],
  namedArgs: Iterable<readonly [name: string, value: T]>,
): Map<string, T> => {
  const bound = new Map(namedArgs);
  const free = params.filter((name) => !bound.has(name));
  for (const [i, value] of positionals.slice(0, free.length).entries()) {
    bound.set(free[i], value);
  }
  return bound;
};
