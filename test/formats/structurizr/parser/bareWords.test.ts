import { describe, expect, it } from "vitest";

import { parseSource } from "../../../../src/formats/structurizr/parser";

const parse = (src: string) => parseSource(src, "w.dsl");

describe("Structurizr DSL — unquoted positional arguments", () => {
  it("accepts bare words in element headers and relationships", () => {
    const src = `workspace {
  !var name abc
  model {
    a = softwareSystem "A" "d" Future
    s = softwareSystem S {
      c = container "C" "d" Java {
        -> a "calls" HTTPS
      }
    }
    a -> c "uses" gRPC Async
    p = person ${"${name}"}
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.tags).toEqual(["Future"]);
    expect(model.boundaries.s?.label).toBe("S");
    expect(model.elements.c).toMatchObject({
      technology: "Java",
      relations: [expect.objectContaining({ to: "a", technology: "HTTPS" })],
    });
    expect(model.elements.a?.relations).toEqual([
      expect.objectContaining({
        to: "c",
        description: "uses",
        technology: "gRPC",
        tags: ["Async"],
      }),
    ]);
    expect(model.elements.p?.label).toBe("abc");
  });

  it("does not read the next line's identifier as a positional", () => {
    const src = `workspace {
  model {
    a = softwareSystem "A"
    b = softwareSystem "B"
    a -> b
    b -> a "back"
    x = softwareSystem X
    y = softwareSystem Y
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a", "b", "x", "y"]);
    expect(model.elements.a?.relations).toEqual([
      expect.objectContaining({ to: "b" }),
    ]);
    expect(model.elements.x?.description).toBe("");
  });

  it("continues a statement across a `\\` line break", () => {
    const src = String.raw`workspace {
  model {
    a = softwareSystem "A"
    b = softwareSystem "B"
    a -> b "uses" \
      HTTPS
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    const rel = model.elements.a?.relations[0];
    expect(rel?.technology).toBe("HTTPS");
    // The range still ends on the original physical line of `HTTPS`.
    expect(rel?.sourceLocation?.end).toEqual({
      line: 6,
      col: 12,
      offset: src.indexOf("HTTPS") + "HTTPS".length,
    });
  });

  it("never continues a comment line ending in a backslash", () => {
    // Reference test.dsl: the comment must not swallow `properties {`.
    const src = String.raw`workspace {
  model {
    // a comment with a split character \
    a = softwareSystem "A"
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });

  it("accepts quoted perspective names, one entry per line", () => {
    const src = `workspace {
  model {
    a = softwareSystem "A" {
      perspectives {
        "Technical Debt" "High debt" "High"
        Security "Fine"
        "Ops" "OK"
      }
    }
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.properties).toMatchObject({
      "perspective.Technical Debt": "High debt",
      "perspective.Technical Debt.value": "High",
      "perspective.Security": "Fine",
      "perspective.Ops": "OK",
    });
  });

  it("substitutes a bare !const value", () => {
    const src = `!const TECH Kotlin
workspace {
  model {
    s = softwareSystem "S" {
      c = container "C" "" \${TECH}
    }
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements.c?.technology).toBe("Kotlin");
  });
});

describe("Structurizr DSL — forms found in public repositories", () => {
  it("takes an unquoted workspace name, but not `extends`", () => {
    const named = parse(
      `workspace eosc "EOSC architecture" { model { a = person "A" } }`,
    );
    expect(named.parseErrors).toEqual([]);
    expect(named.model.workspace).toMatchObject({
      name: "eosc",
      description: "EOSC architecture",
    });
    const child = parse(`workspace extends base.dsl { model { } }`);
    expect(child.parseErrors).toEqual([]);
    expect(child.model.workspace?.name).toBeUndefined();
  });

  it.each([".", "..", "./docs", "../docs"])("skips `!docs %s`", (path) => {
    const { model, parseErrors } = parse(`workspace {
  !docs ${path}
  model {
    a = person "A"
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a"]);
  });

  it("ends an unclosed string with its line", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    a = person "A" "unclosed
    b = softwareSystem "B"
    a -> b "calls" "HTTP" "L1,back
    b -> a "answers""
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.description).toBe("unclosed");
    expect(model.elements.a?.relations[0]?.tags).toEqual(["L1", "back"]);
    expect(model.elements.b?.relations[0]?.description).toBe("answers");
  });

  it("reads an archetype used without an identifier", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    archetypes {
      datastore = container {
        technology "PostgreSQL"
      }
    }
    s = softwareSystem "S" {
      api = container "API"
      datastore "Orders"
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(
      Object.values(model.elements).find((e) => e.label === "Orders"),
    ).toMatchObject({ kind: "ContainerDb", technology: "PostgreSQL" });
  });

  it.each([
    "C#",
    "C++",
    "A#1",
    "V//x",
    "/api/*",
    "/orders/{id}",
    "team@acme.org",
    "8.5%",
    "a,b",
    "Склад",
    "d'Or",
    "key=value",
    "(internal)",
    "http://localhost:8080/{id}",
    "~5",
  ])("reads %s as one word", (word) => {
    const { model, parseErrors } = parse(`workspace {
  model {
    a = softwareSystem ${word} ${word} {
      tags x${word}
      properties {
        k ${word}
      }
    }
    b = softwareSystem B
    a -> b ${word} ${word}
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      label: word,
      description: word,
      properties: { k: word },
      tags: `x${word}`.split(","),
      relations: [{ to: "b", description: word, technology: word }],
    });
    expect(model.elements.b?.label).toBe("B");
  });

  it("reads `#` and `//` behind a statement as values", () => {
    const { model, issues, parseErrors } = parse(`workspace {
  model { # nothing is read behind the brace
    a = softwareSystem A # first
    b = softwareSystem B{ // second {
      description #1
      tags a //b /*c
      properties {
        color #ff0000
        background #00ff00
      } # third }
    }
    a -> b //cdn HTTPS
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      description: "#",
      tags: ["first"],
      relations: [{ to: "b", description: "//cdn", technology: "HTTPS" }],
    });
    // `#1` may be meant, a lone `#` hardly.
    expect(issues).toEqual([
      expect.objectContaining({
        code: "comment-read-as-value",
        message: expect.stringContaining("Line 3: `#`"),
      }),
    ]);
    expect(model.elements.b).toMatchObject({
      label: "B",
      description: "#1",
      tags: ["a", "//b", "/*c"],
      properties: { color: "#ff0000", background: "#00ff00" },
    });
  });

  it.each([
    'a = person "A" # the buyer of',
    'a = person "A" "Buys" // the buyer',
    's = softwareSystem "S" /* the shop */',
    'group "G" # all {\n a = person "A"\n }',
    'a = person "A" {\n properties {\n k v # note\n }\n }',
    'a = person "A" {\n perspectives {\n k v # two words\n }\n }',
    'a = person "A" {\n description "x" # note\n }',
    'a = person "A"\n b = person "B"\n a -> b "x" # the text here',
  ])("says where a comment may stand: %j", (body) => {
    const { parseErrors } = parse(`workspace {\n model {\n ${body}\n }\n}`);
    expect(parseErrors[0]?.message).toMatch(
      /^`(?:#|\/\/|\/\*)` starts a comment only at the start of a line/,
    );
  });

  it("ends a block comment where the reference does", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    /* one */ line */
    /*
      a = person "No"
      # not the end */
      nor */ this
      /* nested
      */
    */
    /* kept, though Structurizr has no code here */ b = person "B"
    c = person "C"
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["b", "c"]);
  });

  it("takes a comment on a continued line as values", () => {
    const { model, parseErrors } = parse(
      'workspace {\r\n model {\r\n a = person "A" \\\r\n  # ${X}\r\n # b \\\r\n # c\r\n }\r\n}\r\n',
    );
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      description: "#",
      tags: ["${X}"],
    });
  });

  it("reads `=` and arrows as values", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    a = softwareSystem "A" = {
      description ->z
      Tags --x->y -/> =
      properties {
        k =
        l ->z
        -> m
      }
      perspectives {
        Cost -> =
      }
    }
    b = person "B" ->
    a -> b -> =
    a ->b "tight"
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a).toMatchObject({
      description: "->z",
      tags: ["--x->y", "-/>", "="],
      properties: {
        k: "=",
        l: "->z",
        "->": "m",
        "perspective.Cost": "->",
        "perspective.Cost.value": "=",
      },
      relations: [
        { to: "b", description: "->", technology: "=" },
        { to: "b", description: "tight" },
      ],
    });
    expect(model.elements.b?.description).toBe("->");
  });

  it.each(["k = v", "k -> v"])("reports three words in properties: %s", (l) => {
    const { parseErrors } = parse(
      `workspace {\n model {\n a = person "A" {\n properties {\n ${l}\n }\n }\n }\n}`,
    );
    expect(parseErrors).not.toEqual([]);
  });

  it("reads assignments and braces written without spaces", () => {
    const { model, parseErrors } = parse(`workspace{
  model{
    a=softwareSystem "A"
    b =softwareSystem "B"{}
    c= softwareSystem X{
      d=container D}
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(Object.keys(model.elements)).toEqual(["a", "b", "d"]);
    expect(model.boundaries.c?.label).toBe("X");
  });

  it("takes keywords and operators as property keys and values", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    a = softwareSystem A {
      properties {
        enterprise model
        Tags ->
        separator =
      }
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.a?.properties).toEqual({
      enterprise: "model",
      Tags: "->",
      separator: "=",
    });
  });

  it("reads unquoted and text-block values in an archetype", () => {
    const { model, parseErrors } = parse(`workspace {
  model {
    archetypes {
      app = container {
        technology Java
        description """
          Two
          lines
        """
        tags one two,three
        properties {
          owner team@acme.org
        }
        perspectives {
          Security none High
          Cost low
          "Scale" "wide"
        }
      }
      https = -> {
        technology HTTPS
        tags secure
      }
    }
    s = softwareSystem S {
      x = app X
      y = app Y
      x --https-> y
    }
  }
}`);
    expect(parseErrors).toEqual([]);
    expect(model.elements.x).toMatchObject({
      technology: "Java",
      description: "Two\nlines",
      tags: ["one", "two", "three"],
      properties: {
        owner: "team@acme.org",
        "perspective.Security": "none",
        "perspective.Security.value": "High",
        "perspective.Cost": "low",
        "perspective.Scale": "wide",
      },
      relations: [{ to: "y", technology: "HTTPS", tags: ["secure"] }],
    });
  });
});
