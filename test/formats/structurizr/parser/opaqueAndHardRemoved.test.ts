import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "test.dsl");

describe("Structurizr parser — opaque workspace blocks", () => {
  it("strips a `views { ... }` block without raising parse errors", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
      }
      views {
        systemContext bank "ctx" {
          include *
          autolayout lr
        }
      }
    }`;
    const { model, parseErrors, opaqueBlocks } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["bank"]).toBeDefined();
    expect(opaqueBlocks).toEqual([expect.objectContaining({ name: "views" })]);
    expect(opaqueBlocks[0]?.range.file).toBe("test.dsl");
  });

  it("strips multiple opaque blocks (views + styles + configuration)", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
      }
      views {
        systemLandscape "all" { include * }
        styles {
          element "Person" { shape Person }
        }
      }
      configuration {
        users {
          "admin@example.com" read
        }
      }
    }`;
    const { parseErrors, opaqueBlocks } = parse(src);
    expect(parseErrors).toEqual([]);
    // `views` (outer) and `configuration`; the inner `styles` lives inside
    // `views` so it is consumed by the outer balance-brace skip.
    expect(opaqueBlocks.map((b) => b.name).sort()).toEqual([
      "configuration",
      "views",
    ]);
  });

  it("balances nested braces inside an opaque block", () => {
    const src = `workspace {
      model { bank = softwareSystem "Bank" }
      views {
        container bank {
          include *
          autolayout lr
          styles { element "x" { shape Box } }
        }
      }
    }`;
    const { parseErrors, opaqueBlocks } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(opaqueBlocks.length).toBe(1);
    expect(opaqueBlocks[0]?.name).toBe("views");
  });

  it("captures source range covering the keyword through closing brace", () => {
    const src = `workspace {
      model { bank = softwareSystem "Bank" }
      views {
        systemContext bank "ctx" { include * }
      }
    }`;
    const { opaqueBlocks } = parse(src);
    const range = opaqueBlocks[0]?.range;
    expect(range?.start.line).toBe(3); // `views {` opens on line 3
    expect(range?.end.line).toBeGreaterThanOrEqual(range.start.line);
  });

  it("leaves a syntactically-broken opaque block to the parser", () => {
    // Missing closing brace — preParse should NOT consume the whole tail
    // of the file, parser should surface a real error.
    const src = `workspace {
      model { bank = softwareSystem "Bank" }
      views {
        systemContext bank "ctx" {
    }`;
    const { parseErrors } = parse(src);
    expect(parseErrors.length).toBeGreaterThan(0);
  });
});

describe("Structurizr parser — auxiliary directives (!docs / !script / etc)", () => {
  it("strips inline `!docs <path>` without errors", () => {
    const src = `workspace {
      model {
        !docs "./docs"
        api = container "API"
      }
    }`;
    const { parseErrors, model } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["api"]).toBeDefined();
  });

  it("strips inline `!decisions <path> <importer>` (two args)", () => {
    const src = `workspace {
      model {
        !decisions "./adrs" "com.example.Importer"
        api = container "API"
      }
    }`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
  });

  it("strips inline `!adrs <path>`", () => {
    const src = `workspace {
      model {
        !adrs "./adrs"
        api = container "API"
      }
    }`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
  });

  it("strips block `!script <lang> { ... }` wholesale", () => {
    const src = `workspace {
      model {
        api = container "API"
        !script "javascript" {
          workspace.model.addPerson("Bot")
        }
      }
    }`;
    const { parseErrors, opaqueBlocks } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(opaqueBlocks.some((b) => b.name.startsWith("!script"))).toBe(true);
  });

  it("skips `!plugin` and `!script` without a block", () => {
    const { model, parseErrors } = parse(`workspace {
      !plugin com.example.Plugin
      !script "scripts/a b.groovy"
      !Script test.kts
      model {
        s = softwareSystem "S" {
          !script test.rb
          a = container "A"
        }
        !script test.groovy
        s {
          description "Reopened"
        }
        !plugin com.example.Plugin {
          name Java
        }
        p = person "P" {
          !script test.groovy
        }
        p -> a {
          !script test.groovy
          tags "x"
        }
        !plugin com.example.Plugin
      }
      views {
        !script test.groovy
      }
      !script test.groovy
    }`);
    expect(parseErrors).toEqual([]);
    expect(model.boundaries.s).toMatchObject({
      description: "Reopened",
      elementNames: ["a"],
    });
    expect(model.elements.p?.relations[0]?.tags).toEqual(["x"]);
  });

  it("strips `archetypes { ... }` block (declaration parses cleanly)", () => {
    // Reference fixture `archetypes.dsl` declares alias→base-kind
    // mappings; aact does not yet support alias usages in the model
    // body, but stripping the declaration block keeps the rest of
    // the file parseable.
    const src = `workspace {
      model {
        archetypes {
          mobile = container "" "Xamarin"
          web = container "" "Spring MVC"
        }
        api = container "API"
      }
    }`;
    const { parseErrors, opaqueBlocks } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(opaqueBlocks.some((b) => b.name === "archetypes")).toBe(true);
  });

  it("strips block `!plugin <id> { ... }` wholesale", () => {
    const src = `workspace {
      model {
        api = container "API"
        !plugin "com.foo.Plugin" {
          key value
        }
      }
    }`;
    const { parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
  });
});

describe("Structurizr parser — keywords as values", () => {
  it.each([
    "views",
    "styles",
    "configuration",
    "branding",
    "terminology",
    "theme",
    "themes",
    "archetypes",
    "enterprise",
    "deploymentEnvironment",
    "deploymentNode",
    "deploymentGroup",
    "infrastructureNode",
    "softwareSystemInstance",
    "containerInstance",
    "instanceOf",
    "healthCheck",
    "properties",
    "perspectives",
    "model",
    "!docs",
    "!adrs",
    "!decisions",
    "!script",
    "!plugin",
    "!components",
    "!ref",
    "!extend",
    "!constant",
    "!element",
    "!relationships",
    "!include",
    "!const",
    "!identifiers",
  ])("reads `%s` as a word behind the first of a statement", (word) => {
    const { model, parseErrors, opaqueBlocks, infoBlocks } = parse(`workspace {
  model {
    p = person "P" "Buys" ${word}
    s = softwareSystem ${word} ${word} {
      description ${word}
      tags a ${word}
      c = container "C" "d" ${word} "core" {
        url https://example.com
      }
    }
    p -> s ${word} ${word} {
      tags x ${word}
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect([...opaqueBlocks, ...infoBlocks]).toEqual([]);
    expect(model.elements.p).toMatchObject({
      tags: [word],
      relations: [
        { to: "s", description: word, technology: word, tags: ["x", word] },
      ],
    });
    expect(model.boundaries.s).toMatchObject({
      label: word,
      description: word,
      tags: ["a", word],
    });
    expect(model.elements.c).toMatchObject({
      technology: word,
      tags: ["core"],
      link: "https://example.com",
    });
  });

  it("still cuts out a block behind `id =` and on one line", () => {
    const { model, parseErrors, opaqueBlocks, infoBlocks } = parse(`workspace {
  model { a = person "A"
    live = deploymentEnvironment "Live" { n = deploymentNode "N" { } }
  }
  views { styles { theme default } } configuration { scope none }
}`);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a"]);
    expect(opaqueBlocks.map((b) => b.name)).toEqual(["views", "configuration"]);
    expect(infoBlocks).toHaveLength(1);
  });

  it("does not count braces in the comments of a script", () => {
    const { model, parseErrors } = parse(`workspace {
  !script groovy {
    run() // a {
    list { it } # {
  }
  model {
    a = person "A"
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });
});

describe("Structurizr parser — hard-removed constructs", () => {
  it("reports `!ref` with the modern replacement hint", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
        !ref bank {
          web = container "Web"
        }
      }
    }`;
    const { parseErrors } = parse(src);
    const refError = parseErrors.find((e) => e.message.includes("!ref"));
    expect(refError).toBeDefined();
    expect(refError?.message).toMatch(/no longer supported/);
    expect(refError?.line).toBeGreaterThan(0);
  });

  it("reports `!extend` with the modern replacement hint", () => {
    const src = `workspace {
      model {
        !extend "https://example/base.dsl" {
        }
      }
    }`;
    const { parseErrors } = parse(src);
    const ext = parseErrors.find((e) => e.message.includes("!extend"));
    expect(ext).toBeDefined();
    expect(ext?.message).toMatch(/`!element`/);
  });

  it("reports `!constant` with rename hint to `!const`", () => {
    const src = `workspace {
      model {
        !constant MY_TAG "platform"
      }
    }`;
    const { parseErrors } = parse(src);
    const c = parseErrors.find((e) => e.message.includes("!constant"));
    expect(c).toBeDefined();
    expect(c?.message).toMatch(/!const/);
  });

  it("reports bare `enterprise` keyword with replacement hint", () => {
    const src = `workspace {
      model {
        enterprise "BigCo" {
          bank = softwareSystem "Bank"
        }
      }
    }`;
    const { parseErrors } = parse(src);
    const e = parseErrors.find((p) => p.message.includes("enterprise"));
    expect(e).toBeDefined();
    expect(e?.message).toMatch(/group/);
  });

  it("surfaces the hard-removed error and lets the parser continue", () => {
    // `!constant NAME VALUE` is a 3-token bare form (no body). The
    // pre-pass drops only `!constant`; the parser still sees the
    // orphan NAME + value tokens and reports normal grammar errors
    // for them. We only assert that the explanatory hard-removed
    // error is in the list.
    const src = `workspace {
      model {
        !constant MY_TAG "platform"
      }
    }`;
    const { parseErrors } = parse(src);
    expect(parseErrors.some((e) => e.message.includes("!constant"))).toBe(true);
  });

  it('strips the whole `enterprise "X" { ... }` block including body', () => {
    const src = `workspace {
      model {
        enterprise "BigCo" {
          bank = softwareSystem "Bank"
        }
        api = container "API"
      }
    }`;
    const { model, parseErrors } = parse(src);
    // One error for `enterprise`; the body is stripped wholesale so
    // declarations after the block still parse cleanly.
    expect(
      parseErrors.filter((e) => e.message.includes("enterprise")).length,
    ).toBe(1);
    expect(model.elements["api"]).toBeDefined();
    // Bank declared INSIDE the enterprise block is intentionally dropped
    // (we cannot represent the enterprise grouping in the Model).
    expect(model.elements["bank"]).toBeUndefined();
  });

  it("strips `!ref bank { ... }` body wholesale", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
        !ref bank {
          web = container "Web"
        }
        api = container "API"
      }
    }`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors.some((e) => e.message.includes("!ref"))).toBe(true);
    expect(model.elements["bank"]).toBeDefined();
    expect(model.elements["api"]).toBeDefined();
  });

  it("a hard-removed token on its own does not block declarations that come before it", () => {
    const src = `workspace {
      model {
        bank = softwareSystem "Bank"
        !ref bank
      }
    }`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors.some((e) => e.message.includes("!ref"))).toBe(true);
    expect(model.elements["bank"]).toBeDefined();
  });
});
