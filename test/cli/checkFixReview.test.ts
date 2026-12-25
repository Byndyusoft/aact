import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { executeCheck } from "../../src/cli/commands/check";
import type { AactConfig } from "../../src/config";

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
  rules: AactConfig["rules"],
) => {
  for (const [name, text] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), text);
  }
  const [entry] = Object.keys(files);
  const type = entry.endsWith(".puml") ? "plantuml" : "structurizr";
  const { data, diagnostics } = await executeCheck(
    { source: { type, path: path.join(dir, entry) }, rules },
    { fix: true },
  );
  const read = (name: string): Promise<string> =>
    fs.readFile(path.join(dir, name), "utf8");
  return {
    text: await read(entry),
    read,
    applied: data.fixesApplied,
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

describe("--fix leaves alone what more than the relation depends on", () => {
  const SHOP = `    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      repo = container "Repo" "" "" "repo"
      web = container "Web"
      api = container "API"
    }
    repo -> db "Saves"`;

  it("a selector's relation of several elements", async () => {
    const dsl = workspace(`${SHOP}
    !elements "element.name==Web || element.name==API" {
      -> db "Reads"
    }`);
    // Whatever the selector supports, nothing may be written for one only.
    const { text } = await fix({ "w.dsl": dsl }, { crud: true });
    expect(text).toBe(dsl);
  });

  it("a fragment included twice", async () => {
    const dsl = workspace(`${SHOP}
    !element web {
      !include common.dsl
    }
    !element api {
      !include common.dsl
    }`);
    const { text, read, skipped } = await fix(
      { "w.dsl": dsl, "common.dsl": '-> db "Reads"\n' },
      { crud: true },
    );
    expect(text).toBe(dsl);
    expect(await read("common.dsl")).toBe('-> db "Reads"\n');
    expect(skipped).toEqual([
      expect.stringContaining("several elements (api, web)"),
    ]);
  });

  it("steps of a view in a file of their own", async () => {
    const dsl = workspace(
      `${SHOP}\n    web -> db "Reads"`,
      "  views {\n    dynamic shop {\n      !include steps.dsl\n    }\n  }",
    );
    const { text, skipped } = await fix(
      { "w.dsl": dsl, "steps.dsl": "web -> db\n" },
      { crud: true },
    );
    expect(text).toBe(dsl);
    expect(skipped).toEqual([
      expect.stringContaining('a dynamic view shows "web -> db"'),
    ]);
  });

  it.each([
    `    prod = deploymentEnvironment "Prod" {
      deploymentNode "Node" {
        w = containerInstance web
        d = containerInstance db
        w -/> d
      }
    }`,
    '    !relationships "web->db" {\n      tag "Slow"\n    }',
    '    !relationships "*->db" {\n      tag "Slow"\n    }',
  ])("a relation referred to by its ends: %s", async (rest) => {
    const dsl = workspace(`${SHOP}\n    web -> db "Reads"\n${rest}`);
    const { text, skipped } = await fix({ "w.dsl": dsl }, { crud: true });
    expect(text).toBe(dsl);
    expect(skipped).toEqual([expect.stringContaining("refers to it")]);
  });

  it("a relation its parent repeats", async () => {
    const dsl = workspace(`${SHOP}
    crm = softwareSystem "CRM" {
      ui = container "UI"
    }
    crm -> db "Reads"
    ui -> db "Reads orders"`);
    const { text, skipped } = await fix({ "w.dsl": dsl }, { crud: true });
    expect(text).toBe(dsl);
    expect(skipped).toContainEqual(
      expect.stringContaining('"crm", which contains "ui"'),
    );
  });
});

describe("acl --fix and a relation the parent repeats", () => {
  const model = (gate: string) =>
    workspace(`    crm = softwareSystem "CRM" {
      ${gate === "crm" ? 'gate = container "Gate" "" "" "acl"' : ""}
      ui = container "UI"
    }
    hub = softwareSystem "Hub" {
      ${gate === "hub" ? 'gate = container "Gate" "" "" "acl"' : ""}
      job = container "Job"
    }
    gate -> email "Sends"
    crm -> email "Uses"
    ui -> email "Writes"`);

  it("rewires it when the ACL is in the same parent", async () => {
    const { text } = await fix({ "w.dsl": model("crm") }, { acl: true });
    expect(text).toContain('ui -> gate "Writes"');
  });

  it("leaves it when the ACL is somewhere else", async () => {
    const dsl = model("hub");
    const { text, skipped } = await fix({ "w.dsl": dsl }, { acl: true });
    expect(text).toBe(dsl);
    expect(skipped).toContainEqual(
      expect.stringContaining('"crm", which contains "ui"'),
    );
  });
});

describe("--fix writes what Structurizr reads", () => {
  it("tells a component's relation from the same one of its container", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      repo = container "Repo" "" "" "repo"
      gate = container "Gate" "" "" "acl"
      web = container "Web" {
        ui = component "UI"
      }
    }
    repo -> db "Reads"
    gate -> email "Sends"
    web -> repo "Reads"
    web -> gate "Pays"
    ui -> db "Reads"
    ui -> email "Pays"`),
      },
      { crud: true, acl: true },
    );
    // The container's own relation comes first, so nothing is implied twice.
    expect(text).toContain('ui -> repo "Reads"');
    expect(text).toContain('ui -> gate "Pays (Email)"');
  });

  it("asks a shared ACL once for the same thing", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    sms = softwareSystem "SMS" "" "External"
    shop = softwareSystem "Shop" {
      gate = container "Gate" "" "" "acl"
      web = container "Web"
    }
    gate -> email "Syncs"
    gate -> sms "Syncs"
    web -> email "Uses"
    web -> sms "Uses"`),
      },
      { acl: true },
    );
    expect(text.match(/web -> gate/g)).toHaveLength(1);
  });

  it("does not name a caller that has no identifier", async () => {
    const dsl = workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      container "Web" {
        -> db "Reads"
      }
      repo = container "Repo" "" "" "repo" {
        -> db "Reads"
      }
    }`);
    const { text, skipped } = await fix(
      { "w.dsl": dsl },
      { crud: true, dbPerService: true },
    );
    expect(text).toBe(dsl);
    expect(skipped).toHaveLength(2);
    expect(skipped[0]).toContain('"Web" is declared without an identifier');
  });

  it("takes names that differ in case for the same", async () => {
    const { text, skipped } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      ordersDb = container "DB" "" "PostgreSQL"
      OrdersREPO = container "Old"
      EmailACL = container "Old ACL"
      web = container "Web"
    }
    web -> ordersDb "Reads"
    web -> email "Sends"`),
      },
      { crud: true, acl: true },
    );
    expect(text).toContain("web -> ordersDb");
    expect(skipped.join("\n")).toContain('"ordersRepo" already exists');
  });

  it("rewrites archetype arrows, constants and continued lines", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    !const DB db
    archetypes {
      https = -> {
        technology "HTTPS"
      }
    }
    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      repo = container "Repo" "" "" "repo"
      web = container "Web"
    }
    repo -> db "Saves"
    web --https-> db "Reads"
    web -> \${DB} "Counts" {
      url https://x
    }
    web -> "db" "Lists"
    web -> db \\
      "Finds" "SQL" {
      url https://y
    }`),
      },
      { crud: true },
    );
    expect(text).toContain('web --https-> repo "Reads"');
    expect(text).toContain('web -> repo "Counts" {\n      url https://x');
    expect(text).toContain('web -> repo "Lists"');
    expect(text).toContain('web -> repo "Finds" {\n      url https://y');
  });

  it("keeps every numbered step in PlantUML", async () => {
    const { text } = await fix(
      {
        "w.puml": `@startuml
Container(api, "Api")
Container(repo, "Repo", $tags="repo")
ContainerDb(db, "DB")
RelIndex(1, api, db, "Reads", "SQL")
RelIndex(2, repo, db, "Reads", "SQL")
RelIndex(3, api, db, "Reads", "SQL")
@enduml
`,
      },
      { crud: true },
    );
    expect(text).toContain("RelIndex(1, api, repo");
    expect(text).toContain("RelIndex(3, api, repo");
  });
});

describe("--fix says why it did nothing", () => {
  it("a container with components calls", async () => {
    const { skipped } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL"
      web = container "Web" {
        ui = component "UI"
      }
    }
    web -> email "Sends"
    web -> db "Reads"`),
      },
      { acl: true, crud: true },
    );
    expect(skipped).toEqual([
      expect.stringContaining('fix acl: "web" calls'),
      expect.stringContaining('fix crud: "web" reaches'),
    ]);
  });

  it("a macro makes the caller", async () => {
    const { skipped } = await fix(
      {
        "w.puml": `@startuml
!procedure $svc($id)
Container($id, "Svc")
!endprocedure
System_Ext(ext, "Ext")
$svc(web)
Rel(web, ext, "Pays")
@enduml
`,
      },
      { acl: true },
    );
    expect(skipped).toEqual([expect.stringContaining("a macro or a loop")]);
  });
});

describe("--fix sees every spelling of a reference", () => {
  const model = (after: string): string => `    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL" "Database"
      web = container "Web"
    }
    web -> email "Mails"
    web -> db "Reads"
${after}`;
  const deployment = (nodes: string, removal: string): string =>
    model(`    deploymentEnvironment "Live" {
      deploymentNode "A" {
${nodes}
      }
      ${removal} {
      }
    }`);

  it.each([
    [
      "instanceOf",
      deployment("w1 = instanceOf web\nd1 = instanceOf db", "w1 -/> d1"),
    ],
    [
      "a continued line",
      deployment(
        "w1 = containerInstance web\nd1 = containerInstance db",
        "w1 \\\n -/> d1",
      ),
    ],
    [
      "a constant and quotes",
      `!const W web\n${deployment("w1 = containerInstance ${W}\nd1 = containerInstance db", '"w1" -/> "d1"')}`,
    ],
    [
      "relationship==",
      model('    !relationships "relationship==web->db" {\n tags "x"\n }'),
    ],
    [
      "source and destination",
      model(
        '    !relationships "relationship.source==web && relationship.destination==db" {\n tags "x"\n }',
      ),
    ],
    [
      "an expression as an end",
      model(
        '    !relationships "web->element.technology==PostgreSQL" {\n tags "x"\n }',
      ),
    ],
  ])("%s", async (_, text) => {
    const result = await fix(
      { "w.dsl": workspace(text) },
      { acl: true, crud: true },
    );
    expect(result.text).toContain('web -> db "Reads"');
    // Only that relation is held back.
    expect(result.text).toContain("email_acl -> email");
  });

  it.each(['web \\\n -> db "x"', '"web" -> "db"', "${S} -> db"])(
    "a step written as %s",
    async (step) => {
      const { text } = await fix(
        {
          "w.dsl": workspace(
            `!const S web\n${model("")}`,
            `views {\n  "dynamic" shop {\n    ${step}\n  }\n}`,
          ),
        },
        { acl: true, crud: true },
      );
      expect(text).toContain('web -> db "Reads"');
      expect(text).toContain("email_acl -> email");
    },
  );

  it("follows an instance by its path", async () => {
    const { text } = await fix(
      {
        "w.dsl": `workspace {
  !identifiers hierarchical
  model {
    shop = softwareSystem "Shop" {
      db = container "DB" "" "PostgreSQL" "Database"
      web = container "Web"
      api = container "API"
    }
    shop.web -> shop.db "Reads"
    shop.api -> shop.db "Writes"
    live = deploymentEnvironment "Live" {
      a = deploymentNode "A" {
        i = containerInstance shop.web
      }
      b = deploymentNode "B" {
        i = containerInstance shop.db
      }
      c = deploymentNode "C" {
        i = containerInstance shop.api
      }
      a.i -/> b.i {
      }
    }
  }
}
`,
      },
      { crud: true },
    );
    expect(text).toContain('shop.web -> shop.db "Reads"');
    expect(text).toContain('shop.api -> shop.db_repo "Writes"');
  });

  it("does not take a word in a description for a name", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      web = container "Web"
      api = container "API"
    }
    pay = web -> email "Mails"
    api -> web "Asks the pay desk"`),
      },
      { acl: true },
    );
    expect(text).toContain('pay = email_acl -> email "Mails"');
  });
});

describe("acl --fix across systems", () => {
  const systems = (after: string): string => `    s1 = softwareSystem "S1" {
      a = container "A"
    }
    s2 = softwareSystem "S2" {
      b = container "B"
    }
    a -> email "Pays"
    b -> email "Refunds"
${after}`;

  it("keeps a relation of the system that a view shows", async () => {
    const { text, skipped } = await fix(
      {
        "w.dsl": workspace(
          systems(""),
          'views {\n  dynamic * {\n    s2 -> email "x"\n  }\n}',
        ),
      },
      { acl: true },
    );
    expect(text).toContain('b -> email "Refunds"');
    expect(text).toContain('a -> email_acl "Pays"');
    expect(skipped).toHaveLength(1);
  });

  it("does not close a cycle through the system the ACL is in", async () => {
    const { text, skipped } = await fix(
      { "w.dsl": workspace(systems('    s1 -> s2 "Asks"')) },
      { acl: true },
    );
    expect(text).toContain('b -> email "Refunds"');
    // Said of the ACL, which is there now.
    expect(skipped.join("\n")).toMatch(/dependency cycle/);
    await fs.writeFile(
      path.join(dir, "w.dsl"),
      workspace(systems('    s1 -> s2 "Asks"')),
    );
    const { diagnostics } = await executeCheck(
      {
        source: { type: "structurizr", path: path.join(dir, "w.dsl") },
        rules: { acl: true },
      },
      { "dry-run": true },
    );
    expect((diagnostics ?? []).map((d) => d.message).join("\n")).toMatch(
      /inside s1.*dependency cycle/,
    );
  });

  it("finds an ACL whose name differs in case", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      web = container "Web"
      Email_ACL = container "R" "" "" "acl"
    }
    web -> email "Mails"`),
      },
      { acl: true },
    );
    expect(text).toContain('web -> Email_ACL "Mails"');
  });
});

it("--fix turns a BiRel that starts at the external system", async () => {
  const { text } = await fix(
    {
      "w.puml": `@startuml
System_Ext(ext, "Ext")
Container(web, "Web")
BiRel(ext, web, "Hooks", "HTTPS")
@enduml
`,
    },
    { acl: true },
  );
  expect(text).toContain('BiRel(ext, ext_acl, "Hooks", "HTTPS")');
  expect(text).toContain('Rel(web, ext_acl, "Hooks")');
});

/** `leads` reads the database of `shop`, which holds `inside` as well. */
const sharedDatabase = (inside: string, more = ""): string => `@startuml
System_Boundary(shop, "Shop") {
  ${inside}
  Container(orders_repo, "Orders Repo", $tags="repo")
  ContainerDb(orders_db, "Orders DB", "PostgreSQL")
}
System_Boundary(crm, "CRM") {
  Container(leads, "Leads")
}
Rel(orders_repo, orders_db, "reads", "SQL")
Rel(leads, orders_db, "reads orders", "SQL")
${more}
@enduml
`;

describe("--fix routes to our own services only", () => {
  const outsiders = [
    'Person(x, "Admin")',
    'Person_Ext(x, "Auditor")',
    'Container_Ext(x, "CDN")',
    'System_Ext(x, "Bank")',
  ];

  it.each(
    outsiders.flatMap((o) => [
      { outsider: o, rule: "crud" },
      { outsider: o, rule: "dbPerService" },
    ]),
  )("$rule never through $outsider", async ({ outsider, rule }) => {
    const source = sharedDatabase(outsider);
    const { text, skipped } = await fix({ "w.puml": source }, { [rule]: true });
    expect(text).toBe(source);
    expect(skipped).toEqual([
      expect.stringContaining('boundary "shop" has no public API'),
    ]);
  });

  it.each(outsiders)("prefers a real API to %s", async (outsider) => {
    const { text, applied } = await fix(
      {
        "w.puml": sharedDatabase(
          `${outsider}\n  Container(api, "API")`,
          'Rel(leads, x, "asks")',
        ),
      },
      { crud: true, dbPerService: true },
    );
    expect(text).toContain('Rel(leads, api, "reads orders")');
    expect(applied).toMatchObject({ introduced: 0, remaining: 0 });
  });

  it("nor through a Structurizr container tagged External", async () => {
    const { skipped } = await fix(
      {
        "w.dsl": workspace(`    shop = softwareSystem "Shop" {
      cdn = container "CDN" "" "" "External"
      repo = container "Repo" "" "" "repo"
      db = container "DB" "" "PostgreSQL"
      repo -> db "Reads"
    }
    crm = softwareSystem "CRM" {
      leads = container "Leads"
      leads -> db "Reads orders"
    }`),
      },
      { crud: true },
    );
    expect(skipped).toEqual([expect.stringContaining("no public API")]);
  });
});

describe("--fix counts the relations acyclic counts", () => {
  const asyncBack = 'Rel(api, leads, "order placed", "Kafka", $tags="async")';
  const viaApi = sharedDatabase('Container(api, "API")', asyncBack);
  const viaAcl = `@startuml
Container(leads, "Leads")
Container(pay_acl, "Payments", $tags="acl")
System_Ext(bank, "Bank")
Rel(leads, bank, "charges")
Rel(pay_acl, bank, "charges")
Rel(pay_acl, leads, "charged", "Kafka", $tags="async")
@enduml
`;

  it.each([
    ["crud", viaApi],
    ["dbPerService", viaApi],
    ["acl", viaAcl],
  ])("%s, with includeAsync", async (rule, source) => {
    const held = await fix(
      { "w.puml": source },
      { [rule]: true, acyclic: { includeAsync: true } },
    );
    expect(held.text).toBe(source);
    expect(held.skipped).toEqual([expect.stringContaining("dependency cycle")]);
    // By default an async relation closes no cycle.
    for (const acyclic of [true, false]) {
      const { applied } = await fix(
        { "w.puml": source },
        { [rule]: true, acyclic },
      );
      expect(applied).toMatchObject({ resolved: 1, introduced: 0 });
    }
  });

  it("around the new ACL too", async () => {
    const source = workspace(`    s1 = softwareSystem "S1" {
      a = container "A"
      a -> email "Pays"
    }
    s2 = softwareSystem "S2" {
      b = container "B"
      b -> email "Refunds"
    }
    s1 -> s2 "Tells" "" "async"`);
    const rules = { acl: true, acyclic: { includeAsync: true } };
    const { text, applied } = await fix({ "w.dsl": source }, rules);
    expect(text).toContain('b -> email "Refunds"');
    expect(applied).toMatchObject({ introduced: 0 });
    const free = await fix({ "w.dsl": source }, { acl: true, acyclic: true });
    expect(free.text).toContain('b -> email_acl "Refunds"');
  });
});

describe("--fix knows an ACL by the options of the acl rule", () => {
  it.each([
    ["tag", 'Container(pay, "Pay", $tags="facade")', { tag: "facade" }],
    ["name", 'Container(pay_ext, "Pay")', { namePatterns: ["*_ext"] }],
  ])("a custom %s", async (_, inside, acl) => {
    const source = sharedDatabase(inside);
    const { text, skipped } = await fix(
      { "w.puml": source },
      { crud: true, acl },
    );
    expect(text).toBe(source);
    expect(skipped).toEqual([expect.stringContaining("no public API")]);
  });

  it("not by the default names that the config replaced", async () => {
    const { text } = await fix(
      { "w.puml": sharedDatabase('Container(stripe_adapter, "Stripe")') },
      { crud: true, acl: { namePatterns: ["*_ext"] } },
    );
    expect(text).toContain('Rel(leads, stripe_adapter, "reads orders")');
  });
});

describe("crud --fix makes what its own options call a repo", () => {
  const source = (more = ""): string => `@startuml
Container(orders, "Orders")
${more}ContainerDb(orders_db, "Orders DB", "PostgreSQL")
Rel(orders, orders_db, "reads", "SQL")
@enduml
`;
  const gateway = { repoTags: [], repoNamePatterns: ["*_gateway"] };

  it("withholds a repo that would not count as one", async () => {
    const { text, skipped } = await fix(
      { "w.puml": source() },
      { crud: gateway },
    );
    expect(text).toBe(source());
    expect(skipped).toEqual([expect.stringContaining("repoTags is empty")]);
  });

  it("leaves an existing repo without a tag the config does not know", async () => {
    const { text, applied } = await fix(
      {
        "w.puml": source(
          'Container(orders_gateway, "Gateway")\nRel(orders_gateway, orders_db, "reads")\n',
        ),
      },
      { crud: gateway },
    );
    expect(text).toContain('Rel(orders, orders_gateway, "reads")');
    expect(text).toContain('Container(orders_gateway, "Gateway")\n');
    expect(applied).toMatchObject({ introduced: 0, remaining: 0 });
  });

  it.each([
    [{ repoTags: [] }, 'Container(orders_repo, "Orders Repo", $tags="repo")'],
    [
      { repoTags: ["dao"], repoNamePatterns: [] },
      'Container(orders_repo, "Orders Repo", $tags="dao")',
    ],
    // A relay publishes events, it is not what others read through.
    [
      { repoTags: ["relay", "repo"] },
      'Container(orders_repo, "Orders Repo", $tags="repo")',
    ],
    [
      { repoTags: ["relay"], repoNamePatterns: [] },
      'Container(orders_repo, "Orders Repo", $tags="relay")',
    ],
  ])("%j", async (crud, declaration) => {
    const { text, applied } = await fix({ "w.puml": source() }, { crud });
    expect(text).toContain(`${declaration}\n`);
    expect(applied).toMatchObject({ introduced: 0, remaining: 0 });
  });
});

describe("--fix gives a new element a name Structurizr accepts", () => {
  const shop = `shop = softwareSystem "Shop" {
      api = container "API"
      db = container "DB" "" "PostgreSQL"
      api -> db "Reads"
    }`;

  it.each([
    ["a group", `db_repo = group "Data" {\n${shop}\n}`, "db_repo_2"],
    ["another case", `DB_Repo = group "Data" {\n${shop}\n}`, "db_repo_2"],
    ["a relation", `${shop}\ndb_repo = api -> email "Asks"`, "db_repo_2"],
    [
      "an environment",
      `${shop}\ndb_repo = deploymentEnvironment "Live" {\n db_repo_2 = deploymentNode "Node"\n}`,
      "db_repo_3",
    ],
    [
      "nothing: only a text says it",
      `${shop}\n// db_repo = group "Data"\napi -> email "db_repo = x"`,
      "db_repo",
    ],
    [
      "an element, of another system",
      `!identifiers hierarchical\n${shop.replace("api -> db", "shop.api -> shop.db")}\ncrm = softwareSystem "CRM" {\n db_repo = container "X"\n}`,
      "db_repo",
    ],
    [
      "a group of its system",
      `!identifiers hierarchical\n${shop.replace("db = container", 'db_repo = group "Data" {\n db = container').replace('"PostgreSQL"', '"PostgreSQL"\n }')}`,
      "db_repo_2",
    ],
    [
      "a group of its system, and an element of another",
      `!identifiers hierarchical\ncrm = softwareSystem "CRM" {\n db_repo = container "X"\n}\n${shop.replace("db = container", 'db_repo = group "Data" {\n db = container').replace('"PostgreSQL"', '"PostgreSQL"\n }')}`,
      "db_repo_2",
    ],
  ])("when %s has it", async (_, model, name) => {
    const { text, applied } = await fix(
      { "w.dsl": workspace(model) },
      { crud: true },
    );
    expect(text).toContain(`${name} = container "Db Repo"`);
    expect(applied).toMatchObject({ introduced: 0, remaining: 0 });
  });

  it("when an included file declares it", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`${shop}\n!include live.dsl`),
        "live.dsl": 'db_repo = deploymentEnvironment "Live"\n',
      },
      { crud: true },
    );
    expect(text).toContain('db_repo_2 = container "Db Repo"');
  });

  it("the ACL too, in the style of the file", async () => {
    const { text } = await fix(
      {
        "w.dsl": workspace(`emailAcl = group "Mail" {
      shop = softwareSystem "Shop" {
        webApi = container "API"
        webApi -> email "Sends"
      }
    }`),
      },
      { acl: true },
    );
    expect(text).toContain('emailAcl2 = container "Email ACL"');
    expect(text).toContain('webApi -> emailAcl2 "Sends"');
    expect(text).toContain('emailAcl2 -> email "Sends"');
  });

  it.each([
    ["crud", "Db Repo", `api -> db "Reads"`],
    ["acl", "Email ACL", `api -> email "Sends"`],
  ])("%s leaves it when a sibling is called that", async (rule, label, rel) => {
    const model = (where: "shop" | "crm"): string => {
      const taken = `x = container "${label}"`;
      return workspace(`shop = softwareSystem "Shop" {
      api = container "API"
      db = container "DB" "" "PostgreSQL"
      group "Data" {
        ${where === "shop" ? taken : ""}
      }
      ${rel}
    }
    crm = softwareSystem "CRM" {
      ${where === "crm" ? taken : ""}
    }`);
    };
    const held = await fix({ "w.dsl": model("shop") }, { [rule]: true });
    expect(held.text).toBe(model("shop"));
    expect(held.skipped).toEqual([
      expect.stringMatching(/"x".* already called/),
    ]);
    const free = await fix({ "w.dsl": model("crm") }, { [rule]: true });
    expect(free.applied).toMatchObject({ resolved: 1, introduced: 0 });
  });

  it.each([
    ["crud", "DB repo", `api -> db "Reads"`, "Db Repo"],
    ["acl", "Email acl", `api -> email "Sends"`, "Email ACL"],
  ])(
    "%s adds it next to a sibling in another case",
    async (rule, label, rel, added) => {
      const { text, applied } = await fix(
        {
          "w.dsl": workspace(`shop = softwareSystem "Shop" {
      api = container "API"
      db = container "DB" "" "PostgreSQL"
      x = container "${label}"
      ${rel}
    }`),
        },
        { [rule]: true },
      );
      expect(text).toContain(`= container "${added}"`);
      expect(applied).toMatchObject({ resolved: 1, introduced: 0 });
    },
  );

  it("tells ACLs apart that front containers of the same name", async () => {
    const foreign = (id: string): string =>
      `${id} = softwareSystem "${id}" "" "External" {\n ${id}_api = container "API" "" "" "External"\n}`;
    const { text, applied } = await fix(
      {
        "w.dsl": workspace(`${foreign("crm")}\n${foreign("erp")}
    shop = softwareSystem "Shop" {
      web = container "Web"
      web -> crm_api "Asks"
      web -> erp_api "Orders"
    }`),
      },
      { acl: true },
    );
    expect(text).toContain('crm_api_acl = container "API ACL"');
    expect(text).toContain('erp_api_acl = container "API ACL (erp_api)"');
    expect(applied).toMatchObject({ introduced: 0, remaining: 0 });
  });

  it("PlantUML takes any label", async () => {
    const { text } = await fix(
      {
        "w.puml": `@startuml
Container(orders, "Orders")
Container(store, "Orders Repo")
ContainerDb(orders_db, "Orders DB")
Rel(orders, orders_db, "reads")
@enduml
`,
      },
      { crud: true },
    );
    expect(text).toContain('Container(orders_repo, "Orders Repo"');
  });
});
