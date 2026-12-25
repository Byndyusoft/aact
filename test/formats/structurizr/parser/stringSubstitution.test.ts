import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "test.dsl");

describe("Structurizr parser — ${...} string substitution", () => {
  it("expands ${NAME} from !const into string literals", () => {
    const src = `!const TEAM "Platform"
workspace {
  model {
    api = container "API" "Owned by \${TEAM}"
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["api"]?.description).toBe("Owned by Platform");
  });

  it("expands ${NAME} from !var as well", () => {
    const src = `!var ENV "prod"
workspace {
  model {
    api = container "API" "Running in \${ENV}"
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["api"]?.description).toBe("Running in prod");
  });

  it("resolves chained references via fixed-point iteration", () => {
    const src = `!const A "\${B}"
!const B "ultimate"
workspace {
  model {
    api = container "API" "\${A}"
  }
}`;
    const { model } = parse(src);
    expect(model.elements["api"]?.description).toBe("ultimate");
  });

  it("leaves unknown ${NAME} references in place (lexer treats as text)", () => {
    const src = `workspace {
      model {
        api = container "API" "Hello \${UNKNOWN}"
      }
    }`;
    const { model } = parse(src);
    expect(model.elements["api"]?.description).toBe("Hello ${UNKNOWN}");
  });

  it("substitutes inside triple-quoted text blocks (TextBlock)", () => {
    const src = `!const ICON "java"
workspace {
  model {
    !const SVG """<icon>\${ICON}</icon>"""
    api = container "API"
  }
}`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
  });

  it("keeps an unquoted ${NAME} one value, whatever is in it", () => {
    const { model, parseErrors } = parse(`workspace {
  !const ORG "Acme Corp"
  !const QUOTED "Say \\"hi\\""
  !const EMPTY ""
  !const HASH "# x"
  model {
    a = softwareSystem \${ORG} "Sells things"
    b = softwareSystem \${QUOTED} \${EMPTY} \${ORG},x
    c = softwareSystem \${HASH} pre-\${ORG}/\${ORG}{
      tags \${ORG}
    }
    a -> b \${ORG} HTTPS
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      label: "Acme Corp",
      description: "Sells things",
      relations: [{ description: "Acme Corp", technology: "HTTPS" }],
    });
    expect(model.elements.b).toMatchObject({
      label: 'Say "hi"',
      description: "",
      tags: ["Acme Corp", "x"],
    });
    expect(model.elements.c).toMatchObject({
      label: "# x",
      description: "pre-Acme Corp/Acme Corp",
      tags: ["Acme Corp"],
    });
  });

  it("substitutes identifiers and keywords", () => {
    const { model, parseErrors } = parse(`workspace {
  !const KIND softwareSystem
  !const ID b
  model {
    a = \${KIND} A
    \${ID} = \${KIND} B
    a -> \${ID}
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.relations[0]?.to).toBe("b");
  });

  it("rejects a statement made by a value of several words", () => {
    // As the reference does: a token stays a token.
    const { parseErrors } = parse(`workspace {
  !const DECL "x = softwareSystem"
  model {
    \${DECL} "X"
  }
}`);
    expect(parseErrors[0]).toMatchObject({ line: 4, column: 5 });
  });

  it("warns once about each undeclared name that reaches the model", () => {
    vi.stubEnv("AACT_FROM_ENV", "leaked");
    const { model, issues } = parse(`workspace {
  !const A "\${B}"
  !const B "\${A}"
  # \${COMMENT}
  model {
    api = softwareSystem "\${AACT_FROM_ENV}" \${AACT_FROM_ENV} "\${A}"
    db = softwareSystem "DB" "\${TEAM} owns it"
  }
  views {
    theme \${THEME}
  }
}`);
    vi.unstubAllEnvs();
    expect(model.elements.api?.label).toBe("\${AACT_FROM_ENV}");
    expect(issues).toEqual([
      expect.objectContaining({
        kind: "loader-warning",
        code: "constant-not-declared",
        message: expect.stringContaining("\${AACT_FROM_ENV}") as string,
      }),
      expect.objectContaining({
        message: expect.stringContaining("\${TEAM}") as string,
      }),
    ]);
  });

  it("ignores a declaration in a comment or a text block", () => {
    const { model, parseErrors, issues } = parse(`workspace {
  !const NAME "Live"
  # !const NAME "Hash"
  // !var NAME Slashes
  /*
  !const NAME "Block"
  !const GONE "Block"
  */
  model {
    a = softwareSystem "\${NAME}" """
      !const NAME "Text"
      """
    b = softwareSystem B # !const
    c = softwareSystem \${NAME} \${GONE}
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.label).toBe("Live");
    expect(model.elements.c).toMatchObject({
      label: "Live",
      description: "\${GONE}",
    });
    expect(issues).toEqual([
      expect.objectContaining({ code: "constant-not-declared" }),
      expect.objectContaining({ code: "comment-read-as-value" }),
    ]);
  });
});
