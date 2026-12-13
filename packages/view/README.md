# `@aact/view`

Browser-based live viewer for the C4 architecture model that
[aact](https://github.com/Byndyusoft/aact) parses. The Structurizr
DSL / C4-PUML / model-json source you point `aact check` at is the
source of truth; `aact view` renders it as an interactive graph
that re-layouts every time you save the file.

## Install

`@aact/view` is an optional companion package. Install alongside
aact in the project you want to inspect:

```bash
npm install -D @aact/view
# or
pnpm add -D @aact/view
```

The core `aact` package detects `@aact/view` via dynamic import; no
configuration plumbing.

## Usage

```bash
npx aact view                    # uses aact.config.ts in cwd
npx aact view architecture.dsl   # or name the source, no config needed
npx aact view --port 4321        # pin port (defaults to 3000 with auto-fallback)
npx aact view --no-open          # skip auto-opening the browser
npx aact view --diff main:architecture.dsl
```

The console prints a URL with a per-session auth token:

```
▸ aact view ready at http://localhost:3000/?token=AbCd…
  watching ./architecture.dsl for changes (Ctrl-C to stop)
```

Open that URL. Saving the source file re-parses through aact-core
and pushes the new model over WebSocket — the graph re-layouts in
place.

`--diff <baseline>` loads the baseline once at boot (file path, git
ref, or stdin with `--diff-format`) and keeps the current side live
from the positional source or `aact.config.ts`. The Changes layer
rings added and changed elements, draws removed ones ghosted in their
old place, and lists every change in the side panel.

## What you see

Standard C4 notation: Person, box, database cylinder, queue pipe,
dashed relationships and boundaries, the Simon Brown palette, a view
title and a legend of what is on the canvas. Light and dark themes
follow the system setting or a choice in the top bar.

Three view modes:

- **Drill** — one C4 level at a time. Double-click a system to open
  its container view: its containers inside a frame, the people and
  systems they talk to outside it. The breadcrumb walks back up.
- **Expand** — open boundaries in place; everything else stays.
- **Flat** — every boundary open at once.

The layer button (A) shows **Issues**: violations of the rules enabled
in `aact.config.ts` (the same rules `aact check` runs) as rings and
counts on the canvas, loader warnings, dependency cycles and fan-in /
fan-out. With `--diff` it shows **Changes** instead.

With no `aact.config.ts` yet, `aact view` opens on a page that says to
run `npx aact init`, and loads the model as soon as a config appears.
A config that exists but does not load still fails as a tool error.

Click an element, boundary or relationship to inspect it: source
location (opens your editor), relationships, issues, and what is one and
two relationships away. H steps the focus through 1 hop, 2 hops and off.
⌘K finds any element, boundary or relationship (⇧↵ opens it isolated);
the download button exports the view as SVG or PNG. View options hide
descriptions, technology or the legend; zoomed far out, descriptions
and relationship labels drop away on their own.

The full visual + interaction spec lives in [`DESIGN.md`](./DESIGN.md).

## Live reload

A chokidar watcher debounces source changes by 80ms and coalesces
in-flight reloads. When the parser fails (broken DSL syntax) the
last good model stays on screen, greyed, under a banner with the
parser message and a link to the failing line — fixing the file
recovers on the next save.

## Protocol vs CLI `ViewData`

Two "view" shapes exist — keep them separate:

- **`aact view`'s `ViewData`** (the core `aact` package) is the `--json`
  envelope _result_ of running the CLI command — a one-shot summary (port,
  URL, whether this companion was found).
- **`@aact/view`'s `ModelEnvelope`** is this package's **live workbench
  protocol** — the payload served at `/api/model` and pushed over `/api/ws`
  on every reload. It carries the normalized Model itself.

They are not interchangeable: the CLI envelope describes _the command run_,
the workbench envelope _streams the model_. Don't conflate them.

## Security

`aact view` listens on `localhost` only. Each session generates a
24-byte random auth token; `/api/model` and the `/api/ws` upgrade
require it as either a query string parameter (first navigation) or
a `HttpOnly` cookie (set on first HTML response). This stops random
browser tabs / extensions on the same machine from reading your
architecture graph or following `vscode://file/...` source links.

## What it doesn't do

- **Editing.** The viewer is read-only. Source DSL/PUML stays the
  authority; your IDE is the editor.
- **Per-user layout persistence.** Positions are deterministic from
  the model — every re-parse re-runs ELK so the layout is
  reproducible across machines.
- **ArchiMate / Deployment view / UML / BPMN.** C4 paradigm only,
  matching aact-core scope.

## Known follow-ups

These are flagged but not built:

- **ELK in a worker** — layout currently runs on the main thread.
  Sub-100ms on typical C4 models (V < 100), can take 300-500ms at
  V > 500. Canonical fix: ship `elkjs/lib/elk-worker.min.js` as a
  static asset via Vite `?url` + `new ELK({ workerUrl })` so ELK
  spawns its own sub-worker out of the main thread.

## License

GPL-3.0, matching aact-core.
