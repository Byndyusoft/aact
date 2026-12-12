// Structurizr JSON/DSL vocabulary — values as they appear in workspace.json
export const STRUCTURIZR_LOCATION_EXTERNAL = "External";

/**
 * Tags that mark a software system external, matched case-insensitively.
 * Real workspaces write `External`, `external`, `External System`; the
 * loader recognises all of them so a model never needs re-tagging for
 * aact. `location External` (JSON export) always counts.
 */
export const EXTERNAL_TAGS: ReadonlySet<string> = new Set([
  "external",
  "external system",
]);

export const hasExternalTag = (tags: readonly string[]): boolean =>
  tags.some((t) => EXTERNAL_TAGS.has(t.toLowerCase()));
export const STRUCTURIZR_INTERACTION_ASYNC = "Asynchronous";
export const STRUCTURIZR_TAG_ASYNC = "async";

export interface StructurizrWorkspace {
  id?: number;
  name: string;
  description?: string;
  model: StructurizrModel;
}

interface StructurizrModel {
  enterprise?: { name: string };
  people?: StructurizrPerson[];
  softwareSystems?: StructurizrSoftwareSystem[];
  /** DSL `element` — loaded as a Container, like the DSL loader does. */
  customElements?: StructurizrCustomElement[];
  /** Deployment view — out of aact's scope; read only to recognise
   * relationships that end at a deployment element. */
  deploymentNodes?: StructurizrDeploymentNode[];
}

/** The deployment-node tree, reduced to the parts that carry ids. */
export interface StructurizrDeploymentNode {
  id?: string;
  children?: StructurizrDeploymentNode[];
  infrastructureNodes?: { id?: string }[];
  containerInstances?: { id?: string }[];
  softwareSystemInstances?: { id?: string }[];
}

export interface StructurizrProperties {
  "structurizr.dsl.identifier"?: string;
  [key: string]: string | undefined;
}

/**
 * Multi-viewpoint annotations на элементе/relation'е (Solution Architect
 * use case — добавить security/scalability/operational view к одной модели).
 * Каждый perspective: { description, value? }. Сохраняем как-есть в properties
 * с prefix'ом `perspective.<name>` для round-trip без потерь.
 *
 * structurizr-cli exports them as an array of `{ name, description,
 * value? }`; older hand-written files use an object keyed by name.
 * Both shapes are accepted.
 */
export interface StructurizrPerspective {
  name?: string;
  description: string;
  value?: string;
  url?: string;
}

export type StructurizrPerspectives =
  | StructurizrPerspective[]
  | Record<string, StructurizrPerspective>;

export interface StructurizrPerson {
  id: string;
  name: string;
  description?: string;
  location?: "External" | "Internal" | "Unspecified";
  tags?: string;
  url?: string;
  group?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
  relationships?: StructurizrRelationship[];
}

export interface StructurizrSoftwareSystem {
  id: string;
  name: string;
  description?: string;
  location?: "External" | "Internal" | "Unspecified";
  tags?: string;
  url?: string;
  group?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
  containers?: StructurizrContainer[];
  relationships?: StructurizrRelationship[];
}

export interface StructurizrCustomElement {
  id: string;
  name: string;
  description?: string;
  metadata?: string;
  tags?: string;
  url?: string;
  group?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
  relationships?: StructurizrRelationship[];
}

export interface StructurizrContainer {
  id: string;
  name: string;
  description?: string;
  technology?: string;
  tags?: string;
  url?: string;
  group?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
  components?: StructurizrComponent[];
  relationships?: StructurizrRelationship[];
}

export interface StructurizrComponent {
  id: string;
  name: string;
  description?: string;
  technology?: string;
  tags?: string;
  url?: string;
  group?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
  relationships?: StructurizrRelationship[];
}

export interface StructurizrRelationship {
  id: string;
  description?: string;
  sourceId: string;
  destinationId: string;
  linkedRelationshipId?: string;
  technology?: string;
  interactionStyle?: "Synchronous" | "Asynchronous";
  tags?: string;
  url?: string;
  properties?: StructurizrProperties;
  perspectives?: StructurizrPerspectives;
}
