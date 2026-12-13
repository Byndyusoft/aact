import {
  hasAnyTag,
  hasTag,
  isAsyncRelation,
  isOwnSoftware,
} from "../../../src/rules/lib/elementRoles";
import { makeModel } from "../../helpers/makeModel";

describe("tag matching ignores case", () => {
  it("hasTag", () => {
    expect(hasTag(["Repo"], "repo")).toBe(true);
    expect(hasTag(["repo"], "REPO")).toBe(true);
    expect(hasTag(["repository"], "repo")).toBe(false);
  });

  it("hasAnyTag", () => {
    expect(hasAnyTag(["ACL"], ["repo", "acl"])).toBe(true);
    expect(hasAnyTag(["x"], ["repo", "acl"])).toBe(false);
    expect(hasAnyTag(["x"], [])).toBe(false);
  });

  it("isAsyncRelation", () => {
    expect(isAsyncRelation({ to: "b", tags: ["ASYNC"] })).toBe(true);
    expect(isAsyncRelation({ to: "b", tags: ["sync"] })).toBe(false);
  });
});

describe("isOwnSoftware", () => {
  const model = makeModel({
    elements: [
      { name: "svc" },
      { name: "user", kind: "Person" },
      { name: "ext", kind: "System", external: true },
    ],
  });

  it("is our containers only", () => {
    expect(isOwnSoftware(model.elements.svc)).toBe(true);
    expect(isOwnSoftware(model.elements.user)).toBe(false);
    expect(isOwnSoftware(model.elements.ext)).toBe(false);
    expect(isOwnSoftware(model.elements.missing)).toBe(false);
  });
});
