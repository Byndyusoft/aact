import { plantumlSyntax } from "../../../src/formats/plantuml/syntax";
import { structurizrDslSyntax } from "../../../src/formats/structurizr/syntax";
import type { Element } from "../../../src/model";
import { applyEdits } from "../../../src/rules/lib/applyEdits";
import { loadPumlString } from "../../helpers/loadPumlString";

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

describe("plantumlSyntax.containerDecl — macro from kind + external", () => {
  it.each([
    ["Container", false, "Container"],
    ["Component", false, "Component"],
    ["ComponentDb", false, "ComponentDb"],
    ["ContainerQueue", true, "ContainerQueue_Ext"],
    ["Component", true, "Component_Ext"],
    ["System", true, "System_Ext"],
    ["Person", false, "Person"],
  ] as const)("%s (external: %s) → %s(", (kind, external, macro) => {
    expect(plantumlSyntax.containerDecl(element({ kind, external }))).toMatch(
      new RegExp(String.raw`^${macro}\(x, "X"`),
    );
  });

  it("Person / System have no technology slot — it rides on $type", () => {
    expect(
      plantumlSyntax.containerDecl(
        element({ kind: "System", technology: "SaaS", description: "d" }),
      ),
    ).toBe('System(x, "X", "d", $type="SaaS")');
  });

  it("joins relation tags with +", () => {
    expect(plantumlSyntax.relationDecl("a", "b", { tags: ["t1", "t2"] })).toBe(
      'Rel(a, b, "", $tags="t1+t2")',
    );
    expect(plantumlSyntax.relationDecl("a", "b", { tags: [] })).toBe(
      'Rel(a, b, "")',
    );
  });
});

describe("plantumlSyntax — text with double quotes", () => {
  it(String.raw`goes into single quotes: PlantUML has no \" escape`, () => {
    expect(
      plantumlSyntax.relationDecl("a", "b", {
        description: 'Uses "pay" now',
        technology: `it's "x"`,
      }),
    ).toBe(`Rel(a, b, 'Uses "pay" now', "it's <U+0022>x<U+0022>")`);
    expect(
      plantumlSyntax.containerDecl(element({ description: 'Handles "x"' })),
    ).toBe(`Container(x, "X", "", 'Handles "x"')`);
  });
});

describe("plantumlSyntax.addTags", () => {
  const retag = async (decl: string, tags: readonly string[] = ["repo"]) => {
    const source = `@startuml\n${decl}\n@enduml`;
    const { model } = await loadPumlString(source);
    const el = Object.values(model.elements)[0];
    const edits = plantumlSyntax.addTags!(el, tags, source);
    if (!edits) return;
    const content = applyEdits(
      source,
      edits.map((e) => ({ kind: "replace" as const, ...e })),
    ).content;
    const { model: after } = await loadPumlString(content);
    return {
      decl: content.split("\n")[1],
      tags: Object.values(after.elements)[0].tags,
    };
  };

  it.each([
    [String.raw`Container(r, "R", $tags="team\d")`, String.raw`"team\d+repo"`],
    [String.raw`Container(r, "R", $tags="a\\b")`, String.raw`"a\\b+repo"`],
    ['Container(r, "R", $tags="")', '"repo"'],
  ])("keeps the tags of %s as written", async (decl, tags) => {
    expect((await retag(decl))?.decl).toBe(`Container(r, "R", $tags=${tags})`);
  });

  it("splits single-quoted arguments like the loader", async () => {
    expect((await retag(`Container(r, 'say "a, b', $link='x)')`))?.decl).toBe(
      `Container(r, 'say "a, b', $link='x)', $tags="repo")`,
    );
  });

  it("writes a tag with a quote in a form PlantUML reads", async () => {
    expect(await retag('Container(r, "R", $tags="a")', ['b"c'])).toEqual({
      decl: 'Container(r, "R", $tags="a+b<U+0022>c")',
      tags: ["a", 'b"c'],
    });
  });

  it("appends a $tags argument when there is none", async () => {
    expect(await retag('Container(r, "R", "Java", "desc")')).toEqual({
      decl: 'Container(r, "R", "Java", "desc", $tags="repo")',
      tags: ["repo"],
    });
  });

  it("extends an existing named $tags argument, keeping the others", async () => {
    expect(
      await retag(
        'ComponentDb_Ext(r, "R, (x)", $tags="legacy", $link="https://x")',
      ),
    ).toEqual({
      decl: 'ComponentDb_Ext(r, "R, (x)", $tags="legacy+repo", $link="https://x")',
      tags: ["legacy", "repo"],
    });
  });

  it("extends a positional tags argument (Container family: slot 5)", async () => {
    expect(await retag('Container(r, "R", "", "", "", "legacy")')).toEqual({
      decl: 'Container(r, "R", "", "", "", "legacy+repo")',
      tags: ["legacy", "repo"],
    });
  });

  it("fills an empty positional tags slot", async () => {
    expect((await retag('Container(r, "R", "", "", "", "")'))?.tags).toEqual([
      "repo",
    ]);
  });

  it("knows which positional is the tags one beside named arguments", async () => {
    expect(
      await retag('Container(r, $label="R", "", "", "", "legacy")'),
    ).toEqual({
      decl: 'Container(r, $label="R", "", "", "", "legacy+repo")',
      tags: ["legacy", "repo"],
    });
  });

  it("uses slot 4 for the Person / System family", async () => {
    expect(await retag('System(r, "R", "d", "", "legacy")')).toEqual({
      decl: 'System(r, "R", "d", "", "legacy+repo")',
      tags: ["legacy", "repo"],
    });
  });

  it("gives up on a tags value it can't read (a constant)", async () => {
    expect(await retag('Container(r, "R", $tags=MY_TAGS)')).toBeUndefined();
  });

  it("gives up without a source location or a macro call", () => {
    expect(
      plantumlSyntax.addTags!(element({}), ["repo"], "Container(x)"),
    ).toBeUndefined();
    expect(
      plantumlSyntax.addTags!(
        element({
          sourceLocation: {
            file: "a.puml",
            start: { line: 1, col: 1, offset: 0 },
            end: { line: 1, col: 4, offset: 3 },
          },
        }),
        ["repo"],
        "abc",
      ),
    ).toBeUndefined();
  });
});

describe("relationDecl — pre-3.2.0 string tags", () => {
  it("writes a plain string tag value as-is in both formats", () => {
    expect(plantumlSyntax.relationDecl("a", "b", { tags: "t1+t2" })).toContain(
      '$tags="t1+t2"',
    );
    expect(
      structurizrDslSyntax.relationDecl("a", "b", { tags: "t1,t2" }),
    ).toContain('tags "t1,t2"');
  });
});

describe("plantumlSyntax.restyleRelation", () => {
  const decl = 'Rel(a, b, "calls")';

  it.each(["Rel_U", "Rel_Neighbor"])("keeps the %s macro", (macro) => {
    expect(
      plantumlSyntax.restyleRelation!(decl, `${macro}(x, y, "z")`, true),
    ).toBe(`${macro}(a, b, "calls")`);
  });

  // `decl` is written from → to: a `_Back` macro would swap it back, a
  // `BiRel` would add the reverse edge.
  it.each([
    ["Rel_Back", "Rel"],
    ["Rel_Back_Neighbor", "Rel_Neighbor"],
    ["BiRel", "Rel"],
    ["BiRel_L", "Rel_L"],
  ])("turns %s into the one-way %s", (macro, forward) => {
    expect(
      plantumlSyntax.restyleRelation!(decl, `${macro}(x, y, "z")`, true),
    ).toBe(`${forward}(a, b, "calls")`);
  });

  it("leaves a plain Rel, RelIndex and non-Rel text alone", () => {
    expect(plantumlSyntax.restyleRelation!(decl, 'Rel(x, y, "z")', true)).toBe(
      decl,
    );
    expect(
      plantumlSyntax.restyleRelation!(decl, 'RelIndex(1, x, y, "z")', true),
    ).toBe(decl);
    expect(plantumlSyntax.restyleRelation!(decl, "garbage", true)).toBe(decl);
    expect(
      plantumlSyntax.restyleRelation!("Container(a)", "Rel_U(x, y)", true),
    ).toBe("Container(a)");
  });
});

describe("plantumlSyntax.addTags — a backslash before the closing quote", () => {
  it.each([
    [
      String.raw`Container(x, "C:\srv\", "Go")`,
      String.raw`Container(x, "C:\srv\", "Go", $tags="repo")`,
    ],
    [
      String.raw`Container(x, "X", "a\", "b\", "", "t\")`,
      String.raw`Container(x, "X", "a\", "b\", "", "t\+repo")`,
    ],
  ])("%s", async (call, fixed) => {
    const source = `@startuml\n${call}\n@enduml\n`;
    const { model } = await loadPumlString(source);
    const edits = plantumlSyntax.addTags!(model.elements.x, ["repo"], source)!;
    const { content } = applyEdits(
      source,
      edits.map((e) => ({ kind: "replace" as const, ...e })),
    );
    expect(content).toContain(fixed);
  });
});

describe("plantumlSyntax.addTags — a positional $CONST is not a named argument", () => {
  it("extends the positional tags slot after a constant label", async () => {
    const source = [
      "@startuml",
      '!$L = "Orders repo"',
      'Container(r, $L, "Java", "d", "", "persist")',
      "@enduml",
    ].join("\n");
    const { model } = await loadPumlString(source);
    const edits = plantumlSyntax.addTags!(model.elements.r, ["repo"], source)!;
    const content = applyEdits(
      source,
      edits.map((e) => ({ kind: "replace" as const, ...e })),
    ).content;
    expect(content).toContain(
      'Container(r, $L, "Java", "d", "", "persist+repo")',
    );
    const { model: after } = await loadPumlString(content);
    expect(after.elements.r.tags).toEqual(["persist", "repo"]);
  });
});

describe("plantumlSyntax.rewriteRelation", () => {
  const rewrite: NonNullable<typeof plantumlSyntax.rewriteRelation> = (
    ...args
  ) => plantumlSyntax.rewriteRelation!(...args);
  const rel = { from: "a", to: "b", description: "calls", technology: "HTTPS" };

  /** Rewrite `decl` (as loaded) and load the result back. */
  const roundTrip = async (
    decl: string,
    change: Partial<Parameters<typeof rewrite>[2]>,
  ) => {
    const frame = (d: string) =>
      [
        "@startuml",
        'Container(a, "A")',
        'Container(b, "B")',
        'Container(c, "C")',
        d,
        "@enduml",
      ].join("\n");
    const { model } = await loadPumlString(frame(decl));
    const [from, relation] = Object.values(model.elements).flatMap((e) =>
      e.relations.map((r) => [e.name, r] as const),
    )[0];
    const before = {
      from,
      to: relation.to,
      description: relation.description,
      technology: relation.technology,
      tags: relation.tags,
    };
    const text = rewrite(decl, before, { ...before, ...change });
    if (text === undefined) return;
    const { model: after } = await loadPumlString(frame(text));
    const edges = Object.values(after.elements).flatMap((e) =>
      e.relations.map((r) => ({ from: e.name, ...r })),
    );
    return { text, edges };
  };

  it.each([
    [
      'Rel($from=a, b, "calls", "HTTPS")',
      { to: "c" },
      'Rel($from=a, c, "calls", "HTTPS")',
    ],
    [
      'Rel(a, b, "calls", $techn="HTTPS", "nightly")',
      { technology: undefined },
      'Rel(a, b, "calls", $techn="", "nightly")',
    ],
    [
      'Rel(a, b, $techn="HTTPS", "calls")',
      { technology: undefined },
      'Rel(a, b, "calls")',
    ],
    [
      'Rel(a, b, $descr="nightly", "calls")',
      { technology: "gRPC" },
      'Rel(a, b, $descr="nightly", "calls", "gRPC")',
    ],
    [
      'Rel(a, b, $label="calls")',
      { technology: "gRPC" },
      'Rel(a, b, $label="calls", $techn="gRPC")',
    ],
    [
      'RelIndex_U($e_index="4", a, b, "calls")',
      { to: "c" },
      'RelIndex_U($e_index="4", a, c, "calls")',
    ],
  ])("binds the arguments of %s", async (decl, change, text) => {
    const out = await roundTrip(decl, change);
    expect(out?.text).toBe(text);
    const { description, technology, to } = {
      ...rel,
      technology: decl.includes("HTTPS") ? "HTTPS" : undefined,
      ...change,
    };
    expect(out?.edges[0]).toMatchObject({ from: "a", to, description });
    expect(out?.edges[0].technology || undefined).toBe(technology);
  });

  it("re-sources a Rel_Back without reversing it", async () => {
    const out = await roundTrip('Rel_Back(b, a, "calls", "HTTPS")', {
      from: "c",
    });
    expect(out?.text).toBe('Rel_Back(b, c, "calls", "HTTPS")');
    expect(out?.edges.map((e) => [e.from, e.to])).toEqual([["c", "b"]]);
  });

  it("redirects a Rel_Back_Neighbor without reversing it", async () => {
    const out = await roundTrip('Rel_Back_Neighbor(b, a, "calls")', {
      to: "c",
    });
    expect(out?.text).toBe('Rel_Back_Neighbor(c, a, "calls")');
    expect(out?.edges.map((e) => [e.from, e.to])).toEqual([["a", "c"]]);
  });

  it("turns a rewired BiRel one-way unless asked to keep it", async () => {
    const out = await roundTrip('BiRel_L(a, b, "sync")', { to: "c" });
    expect(out?.text).toBe('Rel_L(a, c, "sync")');
    expect(out?.edges.map((e) => [e.from, e.to])).toEqual([["a", "c"]]);

    const kept = await roundTrip('BiRel(a, b, "sync")', {
      from: "c",
      keepBidirectional: true,
    });
    expect(kept?.text).toBe('BiRel(c, b, "sync")');
    expect(kept?.edges.map((e) => [e.from, e.to]).sort()).toEqual([
      ["b", "c"],
      ["c", "b"],
    ]);
  });

  it("keeps the RelIndex index, $link, $sprite and extra arguments", async () => {
    const out = await roundTrip(
      String.raw`RelIndex(1, a, b, "calls", "HTTPS", "with \"quotes\"", $sprite="lock", $link="https://x")`,
      { to: "c" },
    );
    expect(out?.text).toBe(
      String.raw`RelIndex(1, a, c, "calls", "HTTPS", "with \"quotes\"", $sprite="lock", $link="https://x")`,
    );
    expect(out?.edges[0]).toMatchObject({
      to: "c",
      order: 1,
      sprite: "lock",
      link: "https://x",
    });
  });

  it("drops a positional technology: removed when last, blanked otherwise", () => {
    expect(
      rewrite('Rel(a, b, "calls", "HTTPS")', rel, {
        ...rel,
        to: "c",
        technology: undefined,
      }),
    ).toBe('Rel(a, c, "calls")');
    expect(
      rewrite('Rel(a, b, "calls", "HTTPS", "descr")', rel, {
        ...rel,
        technology: undefined,
      }),
    ).toBe('Rel(a, b, "calls", "", "descr")');
  });

  it("edits a named $techn argument", () => {
    const decl = 'Rel(a, b, $descr="x", $techn="HTTPS", $sprite="s")';
    const before = { ...rel, description: undefined };
    expect(rewrite(decl, before, { ...before, technology: undefined })).toBe(
      'Rel(a, b, $descr="x", $sprite="s")',
    );
    expect(rewrite(decl, before, { ...before, technology: "gRPC" })).toBe(
      'Rel(a, b, $descr="x", $techn="gRPC", $sprite="s")',
    );
  });

  it("adds a technology and changes the label in place", () => {
    const before = { ...rel, technology: undefined };
    expect(
      rewrite('Rel(a, b, "calls", $tags="t")', before, {
        ...before,
        description: "reads",
        technology: "SQL",
        tags: undefined,
      }),
    ).toBe('Rel(a, b, "reads", "SQL", $tags="t")');
  });

  it("keeps empty arguments in their places", () => {
    expect(
      rewrite('Rel(a, b, "x", )', rel, { ...rel, to: "c", technology: "SQL" }),
    ).toBe('Rel(a, c, "x", "SQL")');
  });

  it("gives up where in-place editing can't express the change", () => {
    // tags change
    expect(
      rewrite('Rel(a, b, "x")', rel, { ...rel, tags: ["new"] }),
    ).toBeUndefined();
    // not a relation macro / no argument list
    expect(rewrite('Container(a, "A")', rel, rel)).toBeUndefined();
    expect(rewrite("Rel_U", rel, rel)).toBeUndefined();
    // a missing endpoint
    expect(rewrite("Rel(a)", rel, rel)).toBeUndefined();
    // no label slot to change
    const noLabel = { ...rel, description: undefined, technology: undefined };
    expect(
      rewrite("Rel(a, b)", noLabel, { ...noLabel, description: "x" }),
    ).toBeUndefined();
  });

  it("puts a technology where the arguments allow", () => {
    const bare = { ...rel, description: undefined, technology: undefined };
    expect(rewrite("Rel(a, b)", bare, { ...bare, technology: "x" })).toBe(
      'Rel(a, b, $techn="x")',
    );
    expect(
      rewrite('Rel($techn="SQL", $from=a, $to=b)', rel, {
        ...rel,
        technology: undefined,
      }),
    ).toBe('Rel($techn="", $from=a, $to=b)');
  });

  it("rewrites named arguments in place", () => {
    const before = { from: "a", to: "b", description: "x", tags: [] };
    expect(
      rewrite('Rel($from=a, $to = "b", $label="x", $link="l")', before, {
        ...before,
        to: "c",
        description: "y",
      }),
    ).toBe('Rel($from=a, $to = c, $label="y", $link="l")');
  });

  it("knows which end of a BiRel it is asked about", () => {
    const before = { from: "web", to: "db", description: "x", tags: [] };
    const after = { ...before, to: "repo" };
    expect(rewrite('BiRel_L(db, web, "x")', before, after)).toBe(
      'Rel_R(web, repo, "x")',
    );
    expect(
      rewrite('BiRel(db, web, "x")', before, {
        ...before,
        from: "acl",
        keepBidirectional: true,
      }),
    ).toBe('BiRel(db, acl, "x")');
  });
});
