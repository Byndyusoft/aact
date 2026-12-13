import { defineCommand } from "citty";

import { version } from "../../package.json";
import { runCli } from "./main";

const main = defineCommand({
  meta: {
    name: "aact",
    version,
    description: "Architecture analysis and compliance tool",
  },
  // Loaded on demand: `aact --version` or `aact rule list` should not
  // pay for importing every command's parsers and formats.
  subCommands: {
    init: () => import("./commands/init").then((m) => m.init),
    check: () => import("./commands/check").then((m) => m.check),
    analyze: () => import("./commands/analyze").then((m) => m.analyze),
    model: () => import("./commands/model").then((m) => m.model),
    diff: () => import("./commands/diff").then((m) => m.diff),
    view: () => import("./commands/view").then((m) => m.view),
    generate: () => import("./commands/generate").then((m) => m.generate),
    rule: () => import("./commands/rule").then((m) => m.rule),
    skill: () => import("./commands/skill").then((m) => m.skill),
  },
});

void runCli(main);
