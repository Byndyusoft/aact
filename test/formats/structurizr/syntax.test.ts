import { structurizrDslSyntax } from "../../../src/formats/structurizr/syntax";
import type { Element } from "../../../src/model";
import { applyEdits } from "../../../src/rules/lib/applyEdits";
import { loadDslString } from "../../helpers/loadDslString";

const element = (over: Partial<Element>): Element => ({
  name: "x",
  label: "X",
  kind: "Container",
  external: false,
  description: "",
  tags: [],
  relations: [],
  ...over,
});

describe("structurizrDslSyntax — escaping and tags", () => {
  it("escapes backslash before quote in relation description / technology", () => {
    expect(
      structurizrDslSyntax.relationDecl("a", "b", {
        description: String.raw`say "hi" C:\path`,
        technology: String.raw`a\"b`,
      }),
    ).toBe(String.raw`a -> b "say \"hi\" C:\\path" "a\\\"b"`);
  });

  it("joins relation tags with a comma", () => {
    expect(
      structurizrDslSyntax.relationDecl("a", "b", { tags: ["t1", "t2"] }),
    ).toBe('a -> b {\n    tags "t1,t2"\n}');
    expect(structurizrDslSyntax.relationDecl("a", "b", { tags: [] })).toBe(
      "a -> b",
    );
  });

  it("round-trips an escaped label through the real loader", async () => {
    const label = String.raw`Orders "v2" C:\db`;
    const decl = structurizrDslSyntax.containerDecl(
      element({ name: "r", label }),
    );
    const model = await loadDslString(
      `workspace {\n  model {\n${decl}\n  }\n}\n`,
    );
    expect(model.elements.r?.label).toBe(label);
  });

  it.each([
    ["Component", "component"],
    ["ComponentDb", "component"],
    ["Person", "person"],
    ["System", "softwareSystem"],
    ["ContainerDb", "container"],
  ] as const)("declares %s with the %s keyword", (kind, keyword) => {
    expect(structurizrDslSyntax.containerDecl(element({ kind }))).toBe(
      `x = ${keyword} "X"`,
    );
  });

  it("declares a hierarchical name by its last segment only", () => {
    expect(
      structurizrDslSyntax.containerDecl(element({ name: "shop.ordersRepo" })),
    ).toBe('ordersRepo = container "X"');
  });
});

describe("structurizrDslSyntax.addTags", () => {
  const retag = async (dsl: string, name: string) => {
    const model = await loadDslString(dsl);
    const edits = structurizrDslSyntax.addTags!(
      model.elements[name],
      ["repo"],
      dsl,
    );
    const content = applyEdits(
      dsl,
      (edits ?? []).map((e) => ({ kind: "replace" as const, ...e })),
    ).content;
    const after = await loadDslString(content);
    return { content, element: after.elements[name] };
  };

  it("adds a tags line to an existing block, keeping nested relations and properties", async () => {
    const dsl = [
      "workspace {",
      "  model {",
      '    repo = container "Repo" {',
      '      description "has { braces }"',
      "      properties {",
      '        "owner" "team-a"',
      "      }",
      '      this -> db "reads" "SQL"',
      "    }",
      '    db = container "DB" "" "PostgreSQL"',
      "  }",
      "}",
      "",
    ].join("\n");
    const { content, element: repo } = await retag(dsl, "repo");
    expect(content).toContain(
      '    repo = container "Repo" {\n      tags "repo"\n      description',
    );
    expect(repo.tags).toContain("repo");
    expect(repo.properties).toEqual({ owner: "team-a" });
    expect(repo.relations.map((r) => r.to)).toEqual(["db"]);
  });

  it("opens a block when the declaration has none", async () => {
    const dsl = [
      "workspace {",
      "  model {",
      '    repo = container "Repo {x}" "d" "Java" "legacy"',
      "  }",
      "}",
      "",
    ].join("\n");
    const { content, element: repo } = await retag(dsl, "repo");
    expect(content).toContain(
      '    repo = container "Repo {x}" "d" "Java" "legacy" {\n        tags "repo"\n    }',
    );
    expect(repo.tags).toEqual(expect.arrayContaining(["legacy", "repo"]));
  });

  it("indents into an empty block from the declaration's own indentation", async () => {
    const dsl =
      'workspace {\n  model {\n    repo = container "Repo" {\n    }\n  }\n}\n';
    const { content, element: repo } = await retag(dsl, "repo");
    expect(content).toContain('container "Repo" {\n        tags "repo"\n    }');
    expect(repo.tags).toContain("repo");
  });

  it("gives up without a source location", () => {
    expect(
      structurizrDslSyntax.addTags!(element({}), ["repo"], ""),
    ).toBeUndefined();
  });
});

describe("structurizrDslSyntax.restyleRelation", () => {
  const restyle = (decl: string, original: string, same: boolean) =>
    structurizrDslSyntax.restyleRelation!(decl, original, same);

  it("keeps the implicit source of a nested relationship", () => {
    expect(restyle('svc -> repo "reads"', '-> db "reads"', true)).toBe(
      '-> repo "reads"',
    );
  });

  it("spells the source out when it changes or was explicit", () => {
    expect(restyle("acl -> ext", "-> ext", false)).toBe("acl -> ext");
    expect(restyle("svc -> repo", "svc -> db", true)).toBe("svc -> repo");
    expect(restyle("weird", "-> db", true)).toBe("weird");
  });
});
