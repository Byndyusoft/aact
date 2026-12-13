import { load } from "../../../../src/formats/structurizr/load";
import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "test.dsl");

const wrap = (perspectives: string, prefix = "") => `workspace {
  model {
    ${prefix}
    s = softwareSystem "S" {
      perspectives {
${perspectives}
      }
    }
  }
}`;

describe("Structurizr parser — perspective block form (DSL 6.1)", () => {
  it("loads the block form next to the one-line form, in source order", () => {
    const { parseErrors, model } = parse(
      wrap(`        "Security" "TLS" "high"
        perspective "Ops" {
          description "runbook"
          value "on-call"
          url "https://example.com/ops"
        }
        Cost "cheap"`),
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.s.properties).toEqual({
      "perspective.Security": "TLS",
      "perspective.Security.value": "high",
      "perspective.Ops": "runbook",
      "perspective.Ops.value": "on-call",
      "perspective.Ops.url": "https://example.com/ops",
      "perspective.Cost": "cheap",
      "perspective.Cost.value": "",
    });
    expect(Object.keys(model.elements.s.properties ?? {})).toEqual([
      "perspective.Security",
      "perspective.Security.value",
      "perspective.Ops",
      "perspective.Ops.value",
      "perspective.Ops.url",
      "perspective.Cost",
      "perspective.Cost.value",
    ]);
  });

  it("defaults description and value when the block omits them", () => {
    const { parseErrors, model } = parse(
      wrap(`        perspective Ops {
          url "https://example.com"
        }`),
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.s.properties).toEqual({
      "perspective.Ops": "",
      "perspective.Ops.value": "",
      "perspective.Ops.url": "https://example.com",
    });
  });

  it("still accepts `perspective` as a one-line perspective name", () => {
    const { parseErrors, model } = parse(wrap(`        perspective "desc"`));
    expect(parseErrors).toEqual([]);
    expect(model.elements.s.properties?.["perspective.perspective"]).toBe(
      "desc",
    );
  });

  it("still accepts `perspective` as an identifier and a name", () => {
    const { parseErrors, model } = parse(`workspace {
  model {
    perspective = softwareSystem "perspective"
    u = person "U"
    u -> perspective "uses"
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.perspective?.label).toBe("perspective");
    expect(model.elements.u?.relations[0]?.to).toBe("perspective");
  });

  it("applies the block form in a reopen body", () => {
    const { parseErrors, model } = parse(`workspace {
  model {
    s = softwareSystem "S"
    s {
      perspectives {
        perspective "Ops" {
          value "x"
        }
      }
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.s.properties).toEqual({
      "perspective.Ops": "",
      "perspective.Ops.value": "x",
    });
  });

  it("propagates block-form perspectives from an archetype", () => {
    const { parseErrors, model } = parse(`workspace {
  model {
    archetypes {
      application = container {
        perspectives {
          Security "TLS"
          perspective "Ops" {
            description "runbook"
            url "https://example.com"
          }
        }
      }
    }
    s = softwareSystem "S" {
      api = application "API"
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.api.properties).toMatchObject({
      "perspective.Security": "TLS",
      "perspective.Ops": "runbook",
      "perspective.Ops.value": "",
      "perspective.Ops.url": "https://example.com",
    });
    expect(model.elements.api.properties).not.toHaveProperty(
      "perspective.perspective",
    );
  });

  it("loads the reproduction fixture", async () => {
    const { model } = await load(
      "test/formats/structurizr/fixtures/perspective-block.dsl",
    );
    expect(model.elements.api.properties).toEqual({
      "perspective.Security": "TLS",
      "perspective.Security.value": "",
      "perspective.Ops": "runbook",
      "perspective.Ops.value": "on-call",
      "perspective.Ops.url": "https://example.com",
    });
  });
});
