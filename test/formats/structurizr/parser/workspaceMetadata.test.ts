import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "test.dsl");

describe("Structurizr parser — workspace metadata", () => {
  it('captures `workspace "Name" "Description"` header into Model.workspace', () => {
    const src = `workspace "Big Bank plc" "Internet Banking Demo" {
      model {}
    }`;
    const { model } = parse(src);
    expect(model.workspace).toEqual({
      name: "Big Bank plc",
      description: "Internet Banking Demo",
    });
  });

  it('captures `workspace extends "..."` into Model.workspace.extendsTarget', () => {
    const src = `workspace extends "https://example/base.dsl" {
      model {}
    }`;
    const { model } = parse(src);
    expect(model.workspace?.extendsTarget).toBe("https://example/base.dsl");
  });

  it("Model.workspace is omitted when the workspace header has no fields", () => {
    const src = `workspace {
      model {}
    }`;
    const { model } = parse(src);
    expect(model.workspace).toBeUndefined();
  });

  it("workspace body `name` / `description` overrides win over the header", () => {
    const src = `workspace "Header Name" "Header Desc" {
      name "Body Name"
      description "Body Desc"
      model {}
    }`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.workspace).toEqual({
      name: "Body Name",
      description: "Body Desc",
    });
  });

  it("workspace body `name` / `description` apply when the header omits them", () => {
    const src = `workspace {
      name "Body Only"
      description "Body Only Desc"
      model {}
    }`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.workspace).toEqual({
      name: "Body Only",
      description: "Body Only Desc",
    });
  });

  it("last `name` override wins when repeated", () => {
    const src = `workspace {
      name "First"
      name "Second"
      model {}
    }`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.workspace?.name).toBe("Second");
  });

  it("opens the workspace and the model without a brace", () => {
    const { model, parseErrors } = parse(`workspace "W" Shop
    !identifiers hierarchical
    model
        a = softwareSystem "A" {
            b = container "B"
        }
    }
    views {
    }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.workspace).toEqual({ name: "W", description: "Shop" });
    expect(Object.keys(model.elements)).toEqual(["a.b"]);

    expect(parse("workspace\n  model {\n  }\n}").parseErrors).toEqual([]);
  });

  it("wants the brace of an element's block", () => {
    const { parseErrors } = parse(`workspace {
  model {
    a = softwareSystem "A"
      b = container "B"
    }
  }
}`);
    expect(parseErrors).not.toEqual([]);
  });
});
