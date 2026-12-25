import { parseSource } from "../../../../src/formats/structurizr/parser";
import { structurizrDslSyntax } from "../../../../src/formats/structurizr/syntax";
import type { SourceLocation } from "../../../../src/model";
import { aclRule } from "../../../../src/rules";
import { applyEdits } from "../../../../src/rules/lib/applyEdits";

// `\`-newline continuations and `${NAME}` substitutions are rewritten
// before lexing. Every SourceLocation must still point into the
// ORIGINAL text — otherwise `check --fix` splices at drifted offsets.

const parse = (src: string) => parseSource(src, "test.dsl");

const slice = (src: string, loc: SourceLocation | undefined): string =>
  loc ? src.slice(loc.start.offset, loc.end.offset) : "";

/** Line/col of an offset, counted the way chevrotain does. */
const lineColOf = (src: string, offset: number) => {
  const before = src.slice(0, offset).split(/\r\n|\r|\n/u);
  return { line: before.length, col: before.at(-1)!.length + 1 };
};

const expectConsistent = (src: string, loc: SourceLocation | undefined) => {
  expect(loc).toBeDefined();
  expect(lineColOf(src, loc!.start.offset)).toEqual({
    line: loc!.start.line,
    col: loc!.start.col,
  });
  const last = lineColOf(src, loc!.end.offset - 1);
  expect({ line: loc!.end.line, col: loc!.end.col }).toEqual({
    line: last.line,
    col: last.col + 1,
  });
};

const SRC = `workspace {
    !const TECH "Java and Spring Boot"
    model {
        ext = softwareSystem "Payments" {
            tags "External"
        }
        ss = softwareSystem "Shop" {
            orders = container "Orders" "Order service" "\${TECH}"
            billing = container "Billing" \\
                "Billing service" \\
                "Go"
        }
        orders -> ext "pays"
        billing -> ext "charges"
    }
}
`;

describe("Structurizr parser — positions survive pre-lex rewrites", () => {
  it("maps elements and relations after a substitution to the original text", () => {
    const { model, parseErrors } = parse(SRC);
    expect(parseErrors).toEqual([]);
    const orders = model.elements["orders"];
    expect(orders.technology).toBe("Java and Spring Boot");
    expect(slice(SRC, orders.sourceLocation)).toBe(
      'orders = container "Orders" "Order service" "${TECH}"',
    );
    expectConsistent(SRC, orders.sourceLocation);

    const billing = model.elements["billing"];
    expect(slice(SRC, billing.sourceLocation)).toBe(
      'billing = container "Billing" \\\n                "Billing service" \\\n                "Go"',
    );
    expectConsistent(SRC, billing.sourceLocation);

    const pays = orders.relations[0];
    expect(slice(SRC, pays.sourceLocation)).toBe('orders -> ext "pays"');
    expect(pays.sourceLocation?.start.line).toBe(13);
    expectConsistent(SRC, pays.sourceLocation);
    const charges = billing.relations[0];
    expect(slice(SRC, charges.sourceLocation)).toBe('billing -> ext "charges"');
    expect(charges.sourceLocation?.start.line).toBe(14);
  });

  it("acl --fix on a !const / continuation source leaves a valid file", () => {
    const { model } = parse(SRC);
    const fixes = aclRule.fix!({
      model,
      violations: [
        { target: "orders", targetKind: "element", message: "" },
        { target: "billing", targetKind: "element", message: "" },
      ],
      syntax: structurizrDslSyntax,
      options: undefined,
    });
    const { content, conflicts } = applyEdits(
      SRC,
      fixes.flatMap((f) => f.edits),
    );
    expect(conflicts).toEqual([]);
    expect(content).toContain('"${TECH}"');
    expect(content).toContain('ext_acl -> ext "pays"');
    expect(content).toContain('ext_acl -> ext "charges"');

    const reparsed = parse(content);
    expect(reparsed.parseErrors).toEqual([]);
    expect(reparsed.model.elements["orders"].technology).toBe(
      "Java and Spring Boot",
    );
    expect(
      reparsed.model.elements["ext_acl"]?.relations.map((r) => r.to),
    ).toEqual(["ext", "ext"]);
  });

  it("reports the right line for the element after a CRLF continuation", () => {
    const src = [
      "workspace {",
      "  model {",
      '    a = softwareSystem "A" \\',
      '      "desc"',
      '    b = softwareSystem "B"',
      "    a -> b",
      "  }",
      "}",
      "",
    ].join("\r\n");
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["a"].description).toBe("desc");
    const b = model.elements["b"].sourceLocation;
    expect(b?.start.line).toBe(5);
    expect(b?.start.col).toBe(5);
    expect(slice(src, b)).toBe('b = softwareSystem "B"');
    expectConsistent(src, b);
    expect(model.elements["a"].relations[0].sourceLocation?.start.line).toBe(6);
  });

  it("covers the whole ${NAME} when its value has several words", () => {
    const src = `workspace {
  !const ORG "Acme Corp"
  model {
    x = softwareSystem \${ORG}
    y = softwareSystem "Y"
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(slice(src, model.elements["x"].sourceLocation)).toBe(
      "x = softwareSystem ${ORG}",
    );
    expect(model.elements["x"].label).toBe("Acme Corp");
    expect(model.elements["y"].sourceLocation?.start.line).toBe(5);
  });

  it("keeps an empty substitution and a cyclic reference positioned", () => {
    const src = `workspace {
  !const EMPTY ""
  !const A "\${B}"
  !const B "\${A}"
  model {
    x = softwareSystem "X\${EMPTY}" "\${A}"
    y = softwareSystem "Y"
  }
}`;
    const { model, parseErrors } = parse(src);
    expect(parseErrors).toEqual([]);
    expect(model.elements["x"].label).toBe("X");
    // Cycle: resolution stops at the repeated name, leaving it verbatim.
    expect(model.elements["x"].description).toBe("${A}");
    expect(slice(src, model.elements["y"].sourceLocation)).toBe(
      'y = softwareSystem "Y"',
    );
  });

  it("reports lex errors and opaque blocks on original positions", () => {
    const src = `workspace {
  !const T "t"
  model {
    a = softwareSystem "\${T}" \\
      "d"
    ~
  }
  views {
    include *
  }
}`;
    const { parseErrors, opaqueBlocks } = parse(src);
    const lexError = parseErrors.find((e) => e.message.includes("~"));
    expect(lexError?.line).toBe(6);
    expect(lexError?.column).toBe(5);
    const views = opaqueBlocks.find((b) => b.name === "views");
    expect(views?.range.start.line).toBe(8);
    expect(slice(src, views?.range)).toBe("views {\n    include *\n  }");
    // `*` inside the views block is still filtered as opaque noise.
    expect(parseErrors.some((e) => e.line === 9)).toBe(false);
  });

  it("keeps hard-removed construct errors on original lines", () => {
    const src = String.raw`workspace {
  model {
    a = softwareSystem "A" \
      "d"
    enterprise "E" {
    }
  }
}`;
    const { parseErrors } = parse(src);
    const err = parseErrors.find((e) => e.message.includes("enterprise"));
    expect(err?.line).toBe(5);
    expect(err?.column).toBe(5);
  });

  it("maps deployment info blocks back to the original lines", () => {
    const src = String.raw`workspace {
  model {
    a = softwareSystem "A" \
      "d"
    deploymentEnvironment "Live" {
    }
  }
}`;
    const { infoBlocks } = parse(src);
    expect(infoBlocks[0]?.range.start.line).toBe(5);
  });
});
