import { fc } from "@fast-check/vitest";

import { computeDiff } from "../../src/diff";
import type { Model } from "../../src/model";
import type { RelationSpec } from "../helpers/makeModel";
import { makeModel } from "../helpers/makeModel";

const relation = fc.record({
  to: fc.constantFrom("b", "c"),
  description: fc.constantFrom("reads", "writes", ""),
  technology: fc.constantFrom("SQL", "HTTPS", ""),
  tags: fc.subarray(["async", "x"]),
});
const relations = fc.array(relation, { minLength: 2, maxLength: 6 });
const shuffled = relations.chain((list) =>
  fc.tuple(
    fc.constant(list),
    fc.shuffledSubarray(list, { minLength: list.length }),
  ),
);
const modelOf = (list: readonly RelationSpec[]): Model =>
  makeModel({
    elements: [{ name: "a", relations: list }, { name: "b" }, { name: "c" }],
  });
const side = { source: "x", format: "model-json" };

it("relations in another order are no change", () =>
  fc.assert(
    fc.property(shuffled, ([one, other]) => {
      const { changes } = computeDiff(modelOf(one), modelOf(other), side, side);
      expect(changes).toEqual([]);
    }),
  ));
