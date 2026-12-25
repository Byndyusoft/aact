<img width="150" height="150" alt="aact logo" src="https://github.com/user-attachments/assets/abbcea49-51c9-4e57-8cbe-a1ed11d1fa48" />

# Architecture As Code Tools (aact)

[![npm version](https://img.shields.io/npm/v/aact)](https://www.npmjs.com/package/aact)
[![test workflow](https://github.com/Byndyusoft/aact/actions/workflows/test.yaml/badge.svg?branch=main)](https://github.com/Byndyusoft/aact/actions/workflows/test.yaml)

🇷🇺 [Русский](README.md) | 🇬🇧 **English**

<p align="center">
  <img src="docs/demo/demo.gif" alt="aact demo: init → check → fix → analyze" width="820"/>
</p>

AACT is a CLI and library for working with architecture models. Describe selected components and relationships in C4-PlantUML or Structurizr, encode constraints as rules and check them on each change. You can also compare the model with deployment configuration.

1. [Check a model and its rules](#architecture-testing)
2. [Build a model from infrastructure configuration](#model-from-infrastructure-configuration)
3. [Test a modular monolith](#modular-monolith-testing)

See the [roadmap](roadmap.md) for what's planned. PRs and issues welcome.

The [pattern catalogue](patterns.md) explains what each check covers and what still needs observation.

<img src="https://github.com/Byndyusoft/aact/assets/1096954/a3c3b3b0-a09b-4da7-aca4-5538159b371c" width="15"/> Telegram channel: [Distributed Systems Architecture](https://t.me/rsa_enc) (Russian)

aact can be used two ways: as a **CLI** (`npx aact check`, auto-fix, artefact generation) or as a **library** (import `aclRule`, `analyzeArchitecture`, etc. into your vitest/jest tests). CLI usage below; library usage in [its own section](#using-as-a-library).

## Quick Start (CLI)

In an empty directory:

```bash
# Creates aact.config.ts and a starter architecture.puml with a
# deliberate direct database access so there's something to fix
npx aact init

# Shows two violations caused by one relation, orders → orders_db:
# crud (database access bypasses the repository) and dbPerService (two owners)
npx aact check

# Apply auto-fix: route orders → orders_db through the existing
# orders_repo — one edit resolves both violations
npx aact check --fix

# Clean again
npx aact check
```

After that, edit `architecture.puml` to describe your own system — the syntax is [C4-PlantUML](https://github.com/plantuml-stdlib/C4-PlantUML).

### Other commands

```bash
npx aact check --dry-run               # preview auto-fix without writing
npx aact model                         # inspect the normalized C4 model
npx aact analyze                       # coupling / cohesion metrics
npx aact view                          # local workbench in the browser (needs @aact/view)
npx aact generate --format plantuml    # .puml from the source, to stdout
npx aact generate --format model-json  # JSON model, to stdout
npx aact generate --format kubernetes  # manifests into ./k8s/ (or --output <dir>)
npx aact generate --format compose     # docker-compose file, to stdout
```

`aact view` ships as a separate package: install it next to aact
(`npm i -D aact @aact/view`) or run it once with
`npx -p aact -p @aact/view aact view`.

`--fix` writes edits back to `source.path`. v3 no longer has a separate `source.writePath`.

### What `aact init` creates

Two files side by side:

- **`aact.config.ts`** — source settings and the set of enabled rules. Uses `import type { AactConfig }` — no runtime package resolution, so `npx aact check` works without `npm install aact`.
- **`architecture.puml`** — a starter C4 diagram with one service, one repository, one DB, and a deliberate direct database access. Replace with your own.

```ts
// aact.config.ts (excerpt)
import type { AactConfig } from "aact";

const config: AactConfig = {
  source: {
    type: "plantuml", // "plantuml" | "structurizr" | "model-json" | "kubernetes" | "compose"
    path: "./architecture.puml",
  },
  rules: {
    acl: true,
    acyclic: true,
    apiGateway: true,
    crud: true,
    dbPerService: true,
    cohesion: true,
    stableDependencies: false,
    commonReuse: true,
  },
};

export default config;
```

## AI agents

aact ships an agent skill (`aact-architect`) and a stable JSON envelope so AI coding agents (Copilot, Claude, Codex, Cursor, Cline) can drive it without parsing text:

```bash
# Install the skill so the agent knows when to invoke aact
npx aact skill install --claude     # Claude Code
npx aact skill install --codex      # Codex (shared ~/.agents/skills path)
npx aact skill install --cursor     # Cursor (same shared path)
npx aact skill install --copilot    # GitHub Copilot (same shared path)
npx aact skill install --cline      # Cline
npx aact skill install --all        # all clients at once
npx aact skill install --ref <tag>  # pin the skill version (branch or tag)

# Machine-readable commands (every command supports --json)
npx aact model --json    # parsed C4 model + diagnostics
npx aact check --json    # violations + suggestedFixes + rule catalogue
npx aact check --sarif   # SARIF v2.1.0 for GitHub Code Scanning
npx aact analyze --json  # cohesion / coupling metrics
```

The skill is not bundled in the npm package: `skill install` clones it with
`git` from [ChS23/aact-architect-skill](https://github.com/ChS23/aact-architect-skill)
(branch `main`), so it needs `git` and network access. `--ref` pins a branch or
tag, and `--repo` points at another repository, such as your fork.

Exit codes: `0` clean, `1` violations, `2` tool error. The envelope shape is stable from `schemaVersion: 1` — see [AGENTS.md](AGENTS.md) for the full agent-facing contract.

## Using as a library

```ts
import {
  plantumlFormat,
  aclRule,
  acyclicRule,
  crudRule,
  analyzeArchitecture,
} from "aact";

// Load via format — returns Model + diagnostic issues.
// `load` is optional on Format, hence `!` (or narrow with `canLoad(format)`)
const { model, issues } = await plantumlFormat.load!("architecture.puml");
for (const issue of issues) console.warn(`model:`, issue);

// Run rules — uniform signature (model, options?) => Violation[]
const aclViolations = aclRule.check(model);
const cyclicViolations = acyclicRule.check(model);
const crudViolations = crudRule.check(model, { repoTags: ["repo", "dao"] });

// Metrics
const { report } = analyzeArchitecture(model);
console.log(`Elements: ${report.elementsCount}`);

// Direct access to elements / boundaries — Record<name, ...>
for (const element of Object.values(model.elements)) {
  console.log(`${element.kind} ${element.name}`);
}
const ordersService = model.elements["orders"];
```

Full API surface: [`Model`](./src/model/types.ts), [`Format`](./src/formats/types.ts), [`RuleDefinition`](./src/rules/types.ts). See `CHANGELOG.md` for v2 → v3 migration notes.

## Examples

Runnable in a clone of the repository: `pnpm install`, then `cd examples/<name>` and `npx aact check`. The example configs and rules import from `../../src` so they run against the repository sources; in your own project, install `aact` and write `import { defineConfig } from "aact"` instead.

- [`examples/ecommerce-structurizr/`](examples/ecommerce-structurizr/) — Structurizr source with `workspace.json` + `workspace.dsl`: an architecture that passes the enabled rules with no violations (a reference clean run).
- [`examples/custom-rules/`](examples/custom-rules/) — PlantUML source + two project rules (`bcIsolation`, `requireOwnerTag`) via `defineConfig` / `defineRule` — how to write and wire your own rules.
- [`examples/violations-demo/`](examples/violations-demo/) — a small set of deliberate violations (`acl`, `crud`, `dbPerService`), useful to see the output and the fixes `--fix` proposes.

Integration test scenarios (for package developers, run via `vitest`):

- [`examples/banking-plantuml/`](examples/banking-plantuml/), [`examples/common-reuse-plantuml/`](examples/common-reuse-plantuml/) and [`examples/microservices-structurizr/`](examples/microservices-structurizr/) — integration tests on real architectures from `fixtures/`.

## Documentation

- [Pattern catalogue](patterns.md) — principles and patterns with worked test examples
- [Guides](docs/guides/) — modeling, CI, custom rules, diff (in Russian)
- [Reference](docs/reference/) — rules, commands, formats (generated from the code)
- [ADRs](ADRs/) — Architecture Decision Records
- [Roadmap](roadmap.md) — what's planned
- [AGENTS.md](AGENTS.md) — instructions for AI coding agents working on aact

## Testing

The test stack is split into four levels:

```bash
pnpm test            # all unit + integration + e2e
pnpm test:unit       # unit only
pnpm test:integration # integration on real fixtures
pnpm test:e2e        # subprocess CLI tests via execa
pnpm test:coverage   # with v8 coverage + thresholds
pnpm test:mutation   # Stryker mutation testing
```

**Test quality metrics:**

- **Coverage** (v8) thresholds in CI — statements ≥95%, branches ≥85%, functions ≥95%, lines ≥95%
- **Mutation testing** (Stryker, `pnpm test:mutation`), run on demand — checks that a meaningful change to the source breaks at least one test
- **Property-based** (`@fast-check/vitest`) tests on option-bearing rules — guards against the "hardcoded literal where the option should be read" bug
- **Inline snapshots** on generators for output-format regression pins
- **E2E** on the `init → check → fix → recheck` chain via `npx aact` in a subprocess

## Talks and articles

### "Architecture is code — why not cover it with tests?!"

<a href="https://www.youtube.com/watch?v=POIbWZh68Cg"><img src="https://github.com/Byndyusoft/aact/assets/1096954/e011958e-12c8-4fb9-97f4-a61779408e4f" width="400"/></a>
<a href="https://www.youtube.com/watch?v=tZ-FQeObSjY"><img src="https://github.com/Byndyusoft/aact/assets/1096954/daea29de-776b-49a0-b781-ad4eba9a2221" width="400"/></a>
https://www.youtube.com/watch?v=POIbWZh68Cg &nbsp;&nbsp;&nbsp;&nbsp;&nbsp; https://www.youtube.com/watch?v=tZ-FQeObSjY

(Talks in Russian.)

[Article on Habr](https://habr.com/ru/articles/800205/) (Russian).

### Architecture auto-generation

<a href="https://www.youtube.com/watch?v=fb2UjqjHGUE"><img src="https://github.com/Byndyusoft/aact/assets/1096954/ecb54a6f-f6c1-4816-972b-c845069e9f4a" width="400"/></a><br/>
https://www.youtube.com/watch?v=fb2UjqjHGUE

(Talk in Russian.)

# Architecture testing

## What it is, the pain it addresses, and where to start

If architecture is "as code", why not cover it with tests?!

When I shared the idea and opened this repository, the response took me by surprise. Other teams were also struggling to keep diagrams current and check that everyone followed the agreed rules. The tests came in handy :)

Suppose the team agrees that the storefront can only reach a carrier through an adapter. A developer adds a direct call and forgets to update the diagram. The diagram is now stale. What if the developer also draws the new arrow? The diagram is accurate again, but the rule still exists only on paper. Who will catch the violation before release?

This gives us two groups of checks.

1. **Is the model up to date?** Compare it with an independent source. For example, if the carrier's address appears in the storefront's deployment configuration, check whether the diagram shows that relationship.
2. **Does the model follow the rule?** Check which services call the carrier. If the diagram already shows the direct call from the storefront, the first check passes and the second catches the violation.

Start with one rule that would be costly to break.

Deployment files only reveal declared relationships. Code, contracts and runtime observations help identify other interactions.

More on the approach, the problems it solves, the workflow of the example in this repo, and the principles checked by the included tests is in the [slides](https://docs.google.com/presentation/d/16_3h1BTIRyREXO_oSqnjEbRJAnN3Z4aX/edit?usp=sharing&ouid=106100367728328513490&rtpof=true&sd=true) (Russian).

### Scope of a check

Suppose we removed the direct call. Could the storefront still be waiting for the carrier to reply through the adapter?

The [delivery decision](ADRs/Local%20delivery%20estimates.md) explains why the store calculates delivery estimates locally and which risks it accepts. The [model](examples/patterns-plantuml/delivery.puml) describes selected relationships and service roles. A [project test](examples/patterns-plantuml/projection.test.ts) loads the model through the AACT library and looks for paths along which the storefront might wait for a carrier. The example implements this rule explicitly. `aact check` does not infer rules from ADR text.

To find out when the customer actually sees an estimate, delay the carrier response in a test environment. Did the estimate appear before the carrier replied? How long did the customer wait?

### Workflow

<img src="https://github.com/Byndyusoft/aact/assets/1096954/9b0ad909-b789-4395-a580-9fb44397afa0" height="350">

### Visualization of one auto-checked principle (no business logic in CRUD services)

<img src="https://github.com/Byndyusoft/aact/assets/1096954/292b1bbd-0f18-40be-9560-65385a1d4df9" height="300">

## Example architecture used in tests

[![C4](fixtures/architecture/Demo%20Tests.svg)](fixtures/architecture/Demo%20Tests.svg)

## Example tests

1. [find diff in configs and uml containers](examples/banking-plantuml/architecture.test.ts) — checks that the list of microservices in the architecture matches the [infrastructure config](fixtures/kubernetes/microservices)
2. [find diff in configs and uml dependencies](examples/banking-plantuml/architecture.test.ts) — checks that microservice dependencies in the architecture match the [infrastructure config](fixtures/kubernetes/microservices)
3. [check that urls and topics from relations exist in config](examples/banking-plantuml/architecture.test.ts) — checks that REST URLs and Kafka topics on relations in the architecture exist in the [infrastructure config](fixtures/kubernetes/microservices)
4. [only acl can depend on external systems](test/rules/acl.test.ts) — checks the chosen ACL (Anti-Corruption Layer) integration principle — only ACL services may depend on external systems
5. [connect to external systems only by API Gateway or kafka](examples/banking-plantuml/architecture.test.ts) — checks that all external integrations go through an API Gateway or Kafka

# Model from infrastructure configuration

Compare the diagram drawn by the author with the one generated from infrastructure configuration.

### Hand-drawn:

[![C4](fixtures/architecture/Demo%20Tests.svg)](fixtures/architecture/Demo%20Tests.svg)

### Auto-generated:

[![C4](fixtures/architecture/Demo%20Generated.svg)](fixtures/architecture/Demo%20Generated.svg)

# Modular monolith testing

Architecture tests apply not only to microservices but to monolith architecture too — especially modular monoliths.

- [Modular monolith architecture testing in C#](https://github.com/Byndyusoft/aact/tree/main/ModularMonolith)

# Code-based architecture testing

You can also extract architecture information from the implementation code itself — particularly if the code is well-structured.

- [Extracting architecture information from system code](https://github.com/Byndyusoft/byndyusoft-architecture-testing)
