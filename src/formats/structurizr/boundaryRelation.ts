/**
 * Message for a relationship aact has to drop because one endpoint is a
 * software system with containers, or a container with components.
 *
 * Structurizr allows such relationships — they describe the system at
 * a coarser level (a System Context view of `user -> shop`). aact maps
 * any element that has children to a `Boundary`, and a Boundary is a
 * grouping, not a node of the dependency graph: it cannot own or
 * receive a `Relation`. Keeping the edge would leave a relation to a
 * name that is not an element, which every rule skips anyway, so it is
 * dropped with an explanation of what to write instead.
 */
export const boundaryRelationMessage = (
  side: "source" | "destination",
  boundary: string,
  from: string,
  to: string,
): string => {
  const fix =
    side === "source"
      ? `start it at the container or component inside "${boundary}" that makes the call`
      : `point it at the container or component inside "${boundary}" that receives the call`;
  return (
    `Relationship "${from} -> ${to}" was dropped: "${boundary}" contains nested elements, ` +
    `so aact models it as a boundary, and boundaries cannot be the ${side} of a relationship. ` +
    `To keep the dependency in the checks, ${fix}.`
  );
};
