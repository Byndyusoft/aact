import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { executeCheck } from "../../src/cli/commands/check";

// Found by an independent review of `--fix`: each of these lost a fact,
// wrote DSL Structurizr rejects, or held back a fix that had nothing to do
// with the reason.

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "aact-fix-review-"));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const fix = async (
  files: Record<string, string>,
  rules: Record<string, boolean>,
) => {
  for (const [name, text] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), text);
  }
  const [entry] = Object.keys(files);
  const type = entry.endsWith(".puml") ? "plantuml" : "structurizr";
  const { diagnostics } = await executeCheck(
    { source: { type, path: path.join(dir, entry) }, rules },
    { fix: true },
  );
  const read = (name: string): Promise<string> =>
    fs.readFile(path.join(dir, name), "utf8");
  return {
    text: await read(entry),
    read,
    skipped: (diagnostics ?? [])
      .filter((d) => d.kind === "fix.skipped")
      .map((d) => d.message),
  };
};

const workspace = (model: string, views = ""): string =>
  `workspace {\n  model {\n    email = softwareSystem "Email" { tags "External" }\n${model}\n  }\n${views}\n}\n`;

describe("--fix declares before use", () => {
  it("moves a relation below a repo declared later", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      api = container "API" {
        -> db "Reads" "SQL"
      }
      repo = container "Repo" "" "" "repo" {
        -> db "Reads" "SQL"
      }
    }`),
      },
      { crud: true },
    );
    expect(text).toContain('}\n      api -> repo "Reads"\n    }');
    expect(text).toContain('api = container "API" {\n      }');
  });

  it.each([
    [
      "an ACL",
      `gate = container "Mail" "" "" "acl" {\n  -> email "Mails"\n}\n`,
    ],
    ["another caller", `aaa = container "A" {\n  -> email "Mails"\n}\n`],
  ])("reads the order across included files: %s", async (_, included) => {
    const { text, read } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      zed = container "Z" {
        -> email "Sends" "SMTP"
      }
      !include part.dsl
    }`),
        "part.dsl": included,
      },
      { acl: true },
    );
    const whole = text.replace("!include part.dsl", await read("part.dsl"));
    const acl = included.startsWith("gate") ? "gate" : "email_acl";
    const declared = whole.indexOf(`${acl} = container`);
    expect(declared).toBeGreaterThan(-1);
    expect(whole.indexOf(`-> ${acl}`)).toBeGreaterThan(declared);
    expect(whole).toContain(`zed -> ${acl} "Sends"`);
  });
});

describe("--fix leaves alone what something else refers to", () => {
  const model = (
    relation: string,
  ): string => `    sms = softwareSystem "SMS" { tags "External" }
    shop = softwareSystem "Shop" {
      api = container "API"
    }
    ${relation}
    api -> sms "Texts"`;
  const named = 'r1 = api -> email "Sends"';

  it.each([
    ["a step by name", named, "views { dynamic shop { r1 } }"],
    [
      "a view that excludes it",
      named,
      "views { container shop { include *\n exclude r1 } }",
    ],
    [
      "another letter case",
      'api -> email "Sends"',
      "views {\n dynamic shop {\n API -> Email\n } }",
    ],
  ])("%s", async (_, relation, views) => {
    const { text, skipped } = await fix(
      { "w.dsl": workspace(model(relation), views) },
      { acl: true },
    );
    expect(text).toContain(relation);
    expect(skipped).toHaveLength(1);
    // The other external system still gets its ACL.
    expect(text).toContain("sms_acl -> sms");
  });

  it("finds views in a file of their own", async () => {
    const { text, skipped } = await fix(
      {
        "w.dsl": workspace(model('api -> email "Sends"'), "!include v.dsl"),
        "v.dsl": "views {\n  dynamic shop {\n    api -> email\n  }\n}\n",
      },
      { acl: true },
    );
    expect(text).toContain('api -> email "Sends"');
    expect(skipped).toHaveLength(1);
  });

  it("keeps a relation shown between a system and a container", async () => {
    const dsl = workspace(
      `    shop = softwareSystem "Shop" {
      sapi = container "Shop API"
      sdb = container "Shop DB" "" "PostgreSQL"
      srepo = container "Repo" "" "" "repo"
    }
    bill = softwareSystem "Billing" {
      bapi = container "API"
    }
    srepo -> sdb "Reads"
    bapi -> sdb "Reads"`,
      "views {\n dynamic shop {\n bill -> sdb\n } }",
    );
    const { text } = await fix({ "w.dsl": dsl }, { crud: true });
    expect(text).toBe(dsl);
  });

  it("rewires a named relation nobody refers to, keeping its name", async () => {
    const { text, skipped } = await fix(
      { "w.dsl": workspace(model(named)) },
      { acl: true },
    );
    expect(text).toContain('r1 = email_acl -> email "Sends"');
    expect(skipped).toEqual([]);
  });

  it("does not take an identifier for a dynamic view", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    dynamic-pricing = softwareSystem "Pricing" {
      api = container "API"
      api -> email "Sends"
    }`),
      },
      { acl: true },
    );
    expect(text).toContain("email_acl -> email");
  });
});

describe("--fix keeps every fact of a relation", () => {
  it("moves the whole block to the ACL", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      api = container "API" {
        -> email "Sends" "SMTP" "Critical" {
          url "https://example.com"
          properties {
            "sla" "99"
          }
        }
      }
    }`),
      },
      { acl: true },
    );
    expect(text).toContain(`email_acl -> email "Sends" "SMTP" "Critical" {
        url "https://example.com"
        properties {
          "sla" "99"
        }
      }`);
  });

  it("tells a relation that says more from the one already there", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      repo = container "Repo" "" "" "repo"
      repo -> db "Reads"
      api = container "API"
      api -> repo "Reads"
      api -> db "Reads" "SQL" "async"
    }`),
      },
      { crud: true },
    );
    expect(text).toContain('api -> repo "Reads (db)" "" "async"');
  });

  it("numbers what a hint alone does not tell apart", async () => {
    const { text } = await fix(
      {
        "w.puml": `@startuml
System_Ext(email, "Email")
Container(api, "API")
Rel(api, email, "Sends", "SMTP")
Rel(api, email, "Sends", "SMTP", $link="one")
Rel(api, email, "Sends", "SMTP", $link="two")
@enduml
`,
      },
      { acl: true },
    );
    expect(text).toContain('"Sends (API)", "SMTP", $link="one"');
    expect(text).toContain('"Sends (API) 2", "SMTP", $link="two"');
  });
});

describe("--fix picks what it can name and what makes sense", () => {
  it("does not reach a database through an ACL", async () => {
    const { text } = await fix(
      {
        "w.puml": `@startuml
System_Boundary(shop, "Shop") {
  Container(sapi, "Shop API")
  Container(email_acl, "Email ACL", $tags="acl")
  ContainerDb(sdb, "DB")
  Container(srepo, "Repo", $tags="repo")
}
System_Boundary(billing, "Billing") {
  Container(bapi, "API")
}
Rel(srepo, sdb, "Reads")
Rel(bapi, email_acl, "Notifies")
Rel(bapi, sdb, "Reads orders", "SQL")
@enduml
`,
      },
      { crud: true },
    );
    expect(text).toContain('Rel(bapi, sapi, "Reads orders")');
  });

  it("does not build a name on a parent without an identifier", async () => {
    const dsl = `workspace {
  !identifiers hierarchical
  model {
    email = softwareSystem "Email" { tags "External" }
    softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      api = container "API" {
        -> db "Reads"
        -> email "Sends"
      }
    }
  }
}
`;
    const { text, skipped } = await fix(
      { "w.dsl": dsl },
      { crud: true, acl: true },
    );
    expect(text).toBe(dsl);
    expect(skipped).toHaveLength(2);
  });

  it("skips only the caller without an identifier", async () => {
    const { text, skipped } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      api = container "API" {
        -> email "Sends"
      }
      container "Worker" {
        -> email "Sends"
      }
    }`),
      },
      { acl: true },
    );
    expect(text).toContain("api -> email_acl");
    expect(skipped).toEqual([expect.stringContaining('"Worker"')]);
  });

  it.each(["repo", "acl"])(
    "does not route through an unnamed %s",
    async (tag) => {
      const target = tag === "repo" ? "db" : "email";
      const dsl = workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      container "Existing" "" "" "${tag}" {
        -> ${target} "Uses"
      }
      api = container "API" {
        -> ${target} "Calls"
      }
    }`);
      const { text, skipped } = await fix(
        { "w.dsl": dsl },
        { [tag === "repo" ? "crud" : "acl"]: true },
      );
      expect(text).toBe(dsl);
      expect(skipped).toEqual([expect.stringContaining('"Existing"')]);
    },
  );
});
