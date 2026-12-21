import type { Model, Relation } from "../../model";
import { nestingOf } from "../../model";

/** An edge of a dependency graph — a `Relation`, or anything with a target. */
export interface DependencyEdge {
  readonly to: string;
}

/**
 * Strongly connected components with a cycle in them (more than one
 * member, or a self-relation), members in graph order, components by
 * their first member. Tarjan, iterative: a long call chain must not
 * overflow the stack. Every edge has to end at a node of the graph.
 */
export const cyclicComponents = (
  graph: ReadonlyMap<string, readonly DependencyEdge[]>,
): string[][] => {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: Set<string>[] = [];
  let counter = 0;

  for (const root of graph.keys()) {
    if (index.has(root)) continue;
    // Each frame: node and the position of the next edge to explore.
    const frames: { node: string; edge: number }[] = [{ node: root, edge: 0 }];
    index.set(root, counter);
    low.set(root, counter++);
    stack.push(root);
    onStack.add(root);

    while (frames.length > 0) {
      const frame = frames.at(-1)!;
      const edges = graph.get(frame.node)!;
      if (frame.edge < edges.length) {
        const next = edges[frame.edge++].to;
        if (!index.has(next)) {
          index.set(next, counter);
          low.set(next, counter++);
          stack.push(next);
          onStack.add(next);
          frames.push({ node: next, edge: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.node, Math.min(low.get(frame.node)!, index.get(next)!));
        }
        continue;
      }
      frames.pop();
      const parent = frames.at(-1);
      if (parent) {
        low.set(
          parent.node,
          Math.min(low.get(parent.node)!, low.get(frame.node)!),
        );
      }
      if (low.get(frame.node) !== index.get(frame.node)) continue;
      const members = new Set<string>();
      let member: string;
      do {
        member = stack.pop()!;
        onStack.delete(member);
        members.add(member);
      } while (member !== frame.node);
      const cyclic =
        members.size > 1 ||
        graph.get(frame.node)!.some((r) => r.to === frame.node);
      if (cyclic) components.push(members);
    }
  }
  // Members, and components by their first member, in graph order.
  const order = new Map([...graph.keys()].map((n, i) => [n, i]));
  const byOrder = (a: string, b: string): number =>
    order.get(a)! - order.get(b)!;
  return components
    .map((members) => [...members].toSorted(byOrder))
    .toSorted((a, b) => byOrder(a[0], b[0]));
};

/**
 * Whether every relation inside the component is detailed by relations
 * between nested elements. Such a component repeats, one level up, what
 * the lower level already answers, so it is not reported a second time.
 */
export const isDetailedCycle = (
  model: Model,
  graph: ReadonlyMap<string, readonly Relation[]>,
  members: readonly string[],
): boolean => {
  const nesting = nestingOf(model);
  const inside = new Set(members);
  return members.every((from) =>
    graph
      .get(from)!
      .filter((r) => inside.has(r.to))
      .every((r) => nesting.isDetailed(from, r)),
  );
};
