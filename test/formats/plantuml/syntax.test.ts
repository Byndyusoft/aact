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

describe("relationDecl — pre-3.1.1 string tags", () => {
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

  it.each(["Rel_U", "Rel_Neighbor", "Rel_Back", "BiRel", "BiRel_L"])(
    "keeps the %s macro",
    (macro) => {
      expect(
        plantumlSyntax.restyleRelation!(decl, `${macro}(x, y, "z")`, true),
      ).toBe(`${macro}(a, b, "calls")`);
    },
  );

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
