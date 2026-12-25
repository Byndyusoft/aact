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

/** What a macro argument may call: the counters of `C4_Dynamic` and the
 *  names of shapes, line styles and legend sizes. */
export const C4_VALUE_FUNCTIONS: ReadonlySet<string> = new Set(
  (
    "Index LastIndex SetIndex RoundedBoxShape EightSidedShape SharpCornerShape " +
    "DashedLine DottedLine BoldLine SolidLine None Small Normal LEGEND"
  ).split(" "),
);

/** The `$…` functions and procedures the library defines for itself. */
export const C4_HELPERS: ReadonlySet<string> = new Set(
  (
    "addBoundaryPostfix addElementTagInclReuse addMaskFlag addRelTagToLegend addTagToLegend " +
    "bl breakDescr breakLabel breakNewLineDescr breakNewLineLabel breakNewLineTechn breakNode " +
    "breakTechn breakText breakWithNewline clearPersonRestore clearRestore colorWithHash " +
    "colorWithoutHash combineMaskWithTag combineMasks contrastLegend defineRelSkinparams " +
    "defineSkinparams down elementTagSkinparams fillMissing fixHeaderColumns flatLegend " +
    "getBoundary getElementBase getElementLine getHiddenLine getHideStereotype getLegendArea " +
    "getLegendDetailsSize getLegendTable getLink getNode getNode_L getNode_R getParticipant " +
    "getPerson getPrefix getProps getProps_L getProps_R getRel getSprite l_down l_left " +
    "l_right l_up left orFlags resetMask restoreEmpty right setTagLegendVariables " +
    "setTagRelLegendVariables showActiveLegendEntries smallVersionSprite tagLegendMask " +
    "toElementArg toRelArg toStereos up updatePropColumns updateTechWithElementType"
  )
    .split(" ")
    .map((name) => `$${name}`),
);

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
  let next = 0;
  for (const name of params) {
    if (next === positionals.length) break;
    if (!bound.has(name)) bound.set(name, positionals[next++]);
  }
  return bound;
};
