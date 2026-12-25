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
  it("escapes a quote and keeps a backslash in relation description / technology", () => {
    expect(
      structurizrDslSyntax.relationDecl("a", "b", {
        description: String.raw`say "hi" C:\path`,
        technology: String.raw`a\"b`,
      }),
    ).toBe(String.raw`a -> b "say \"hi\" C:\path" "a\\"b"`);
  });

  it("escapes line breaks: a string can't span lines", () => {
    expect(
      structurizrDslSyntax.relationDecl("a", "b", {
        description: "one\r\ntwo\r",
      }),
    ).toBe(String.raw`a -> b "one\ntwo\n"`);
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

  it("finds the block behind a word with a quote in it", async () => {
    const { content, element: repo } = await retag(
      'workspace {\n  model {\n    repo = container it"s {\n    }\n  }\n}\n',
      "repo",
    );
    expect(content).toContain('it"s {\n        tags "repo"\n    }');
    expect(repo).toMatchObject({ label: 'it"s', tags: ["repo"] });
  });

  it("tells a word in braces from a block", async () => {
    const { content, element: repo } = await retag(
      "workspace {\n  model {\n    repo = container /repo/{id} C# {id}\n  }\n}\n",
      "repo",
    );
    expect(content).toContain('/repo/{id} C# {id} {\n        tags "repo"');
    expect(repo).toMatchObject({ label: "/repo/{id}", tags: ["repo"] });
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

describe("structurizrDslSyntax.rewriteRelation", () => {
  const rewrite: NonNullable<typeof structurizrDslSyntax.rewriteRelation> = (
    ...args
  ) => structurizrDslSyntax.rewriteRelation!(...args);
  const rel = { from: "a", to: "b", description: "reads", technology: "SQL" };

  it("keeps the identifier and the { … } block when redirecting", async () => {
    const decl = 'r1 = a -> b "reads" "SQL" {\n  url "https://x"\n}';
    const text = rewrite(decl, rel, { ...rel, to: "c", technology: undefined });
    expect(text).toBe('r1 = a -> c "reads" {\n  url "https://x"\n}');
    const model = await loadDslString(
      [
        "workspace {",
        "  model {",
        "    s = softwareSystem S {",
        "      a = container A",
        "      b = container B",
        "      c = container C",
        `      ${text}`,
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
    expect(model.elements.a.relations[0]).toMatchObject({
      to: "c",
      description: "reads",
      link: "https://x",
    });
    expect(model.elements.a.relations[0].technology).toBeUndefined();
  });

  it("re-sources an explicit source, or names the implicit one", () => {
    expect(rewrite('a -> b "reads" "SQL"', rel, { ...rel, from: "acl" })).toBe(
      'acl -> b "reads" "SQL"',
    );
    expect(rewrite('-> b "reads" "SQL"', rel, { ...rel, from: "acl" })).toBe(
      'acl -> b "reads" "SQL"',
    );
    expect(rewrite("a->b", rel, { ...rel, to: "c" })).toBe("a->c");
  });

  it("rewrites the description / technology strings, keeping the tags string", () => {
    expect(
      rewrite('a -> b "reads" "SQL" "t1,t2"', rel, {
        ...rel,
        technology: undefined,
      }),
    ).toBe('a -> b "reads" "" "t1,t2"');
    const bare = { ...rel, description: undefined, technology: undefined };
    expect(rewrite("a -> b", bare, { ...bare, technology: "gRPC" })).toBe(
      'a -> b "" "gRPC"',
    );
    expect(rewrite("a -> b", bare, { ...bare, description: "x" })).toBe(
      'a -> b "x"',
    );
    expect(
      rewrite(
        'a -> b "" "SQL"',
        { ...rel, description: undefined },
        {
          ...rel,
          description: undefined,
          technology: undefined,
        },
      ),
    ).toBe("a -> b");
  });

  it("takes a quote inside a word for a part of it", () => {
    expect(
      structurizrDslSyntax.rewriteRelation!(
        'a -> b"c "reads"',
        { from: "a", to: 'b"c', description: "reads", tags: [] },
        { from: "a", to: "d", description: "reads", tags: [] },
      ),
    ).toBe('a -> d "reads"');
  });

  it("gives up on what it can't edit in place", () => {
    expect(rewrite("a -> b", rel, { ...rel, tags: ["x"] })).toBeUndefined();
    expect(rewrite('a = container "A"', rel, rel)).toBeUndefined();
    expect(rewrite('a -> b "x" // note', rel, rel)).toBeUndefined();
    expect(rewrite('a -> b "unterminated', rel, rel)).toBeUndefined();
  });
});

describe("structurizrDslSyntax.relationDecl — bidirectional", () => {
  it("writes the reverse edge as a second relationship", () => {
    expect(
      structurizrDslSyntax.relationDecl("a", "b", {
        description: "sync",
        bidirectional: true,
      }),
    ).toBe('a -> b "sync"\nb -> a "sync"');
  });
});

describe("structurizrDslSyntax.canReference", () => {
  it.each([
    ['db = container "DB"', true],
    ["db = container C#", true],
    ['container "DB"', false],
    ["container Склад", false],
    ["container ${NAME}", false],
    ["container {id}", false],
    ["container {", true],
  ])("%s: %s", (source, expected) => {
    const at = (offset: number) => ({ offset, line: 1, col: offset + 1 });
    expect(
      structurizrDslSyntax.canReference!(
        element({
          sourceLocation: { file: "w", start: at(0), end: at(source.length) },
        }),
        source,
      ),
    ).toBe(expected);
  });
});
