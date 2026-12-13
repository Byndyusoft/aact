# aact view — Design

This file is the design contract for `@aact/view`, for people and for
agents. It pins how the workbench looks and behaves, and why. A change
that breaks a **MUST** updates this file in the same PR and says why.
Tokens live in [`ui/src/theme.css`](./ui/src/theme.css); components read
tokens only.

Architectural rationale: `ADRs/Architecture workbench (aact view).md`.

## Principles

1. **The diagram leads, chrome recedes.** Every piece of chrome earns its
   place against canvas area.
2. **Notation first.** Architects read C4 before they read our UI. We never
   trade a C4 convention for style.
3. **Every visual choice is a decision.** No xyflow, Svelte or browser
   default ships unreviewed.
4. **Show only real data.** The UI renders what aact produces — no invented
   numbers, no generated summaries. aact ships no LLM features.
5. **Restraint.** One way to do a thing; few tokens, few surfaces, few
   colours.

## C4 notation (MUST)

- Shapes: Person = rounded body with a head circle on top; `*Db` = vertical
  cylinder; `*Queue` = horizontal pipe; everything else = box.
- Element text, centred: **name** (15/600) → `[Type: technology]` (11) →
  description (12, at most two lines). The type line reads the same in the
  node, the inspector and the legend: `Container: PostgreSQL`,
  `Software System, external`.
- Relationships are **dashed** (5/4), one direction, fixed 9×8 arrowhead.
  Label: description, then `[technology]` on a second line. Parallel
  relationships between the same two visible nodes merge into one edge
  labelled `N relationships` + `[tech, …]`.
- Boundaries are **dashed**, 1.5px; label `name [Type]` top-left inside.
- External elements are neutral grey, and say `external` in text — never
  colour alone.
- Identity colours keep Simon Brown's hues (Person → System → Container →
  Component). Adjacent levels stay distinguishable in both themes.
- Every view has a title (`System landscape view`, `Container view: X`,
  `Expand view: W`, `Flat view: W`), element counts, and a legend listing
  only what is on the canvas, plus overlay keys when a layer is on.

## Tokens (MUST)

| Group          | Values                                                                                    |
| -------------- | ----------------------------------------------------------------------------------------- |
| Font           | system UI stack; mono `ui-monospace, SFMono-Regular, Menlo`. No web-font fetch (offline). |
| Type sizes     | **11 / 12 / 13 / 15** px. 13 is the base.                                                 |
| Weights        | 400, 500, 600.                                                                            |
| Numbers        | `tabular-nums` on counts, zoom %, times.                                                  |
| Spacing        | 4 / 8 / 12 / 16 / 24 / 32.                                                                |
| Radii          | 4 (controls, chips), 8 (nodes, panels), 12 (boundaries).                                  |
| Control height | 28px everywhere.                                                                          |
| Opacity        | 1, or 0.45 for removed diff items only. De-emphasis is colour (`--dim`, `--muted`).       |
| Stroke         | 1px hairlines; 1.5px edges and boundaries; 2px node borders and rings (ring offset 3px).  |
| Elevation      | Canvas, docked panels, popovers. Only popovers cast a shadow.                             |

Colour: one cool neutral ramp (OKLCH), each step one job (canvas, panel,
hover, active, line, strong, dim, muted, text2, text). Dark base is not
black. One accent for selection, focus and links — not purple, no
gradients. Status hues have one meaning each: error red (violations,
cycles), warning amber, added green, modified violet. Text ≥ 4.5:1,
edges/rings/UI graphics ≥ 3:1 (WCAG 1.4.3 / 1.4.11).

## Layout and chrome

- Top bar, 48px: logo, workspace, live status | Drill / Expand / Flat (the
  only segmented control) | find, layer, view settings, export, theme,
  help — icons.
- Inspector docked right, 320px; opens on selection or with a layer;
  closes with Esc. Below 900px it becomes a bottom sheet.
- Canvas overlays: breadcrumb top-left (no card), zoom bottom-right, title
  and legend as one card bottom-left. No minimap, no background grid, no
  xyflow attribution or default controls.
- Fit view leaves room for the overlays; Expand and Flat lay out both
  RIGHT and DOWN and keep the one that fits the canvas better.

## Icons over words (MUST)

Any action an icon can name is an icon-only button with a tooltip (name +
shortcut) and an `aria-label`: fit, zoom, theme, settings, close, help,
open in editor, focus, expand, collapse. Words stay where an icon would be
ambiguous: names, messages, counts, rule ids. One family: Lucide geometry
inlined in [`ui/src/icons.ts`](./ui/src/icons.ts), `currentColor`, stroke
1.25 at 16px. No emoji or unicode glyphs as icons.

## Canvas states

- Selection: 2px accent ring; incident edges strong. Focus (inspector,
  or H) cascades: 1 hop stays as is, the 2nd hop keeps its outline and
  loses its tint, anything further turns to `--dim` stroke and `--muted`
  text — readable, never transparent. Edges on a path outward from the
  selection stay; the rest go faint.
- Hover previews the incident edges. No hover lift, no animation.
- Changes layer (`view --diff`): added = green ring + plus badge, modified
  = violet ring + tilde, renamed/moved = dashed violet ring. Changed
  relationships take the same hue.
- Issues layer: rule violations (the rules `aact check` runs with this
  config) ring the node red with a count badge; loader warnings ring it
  amber, dashed. Issues inside a collapsed boundary add up on it. A
  relationship a violation points at (its own location or a related one)
  turns red. Cycle members get a cycle badge and the edges between them
  turn red; the panel lists the cycle hop by hop, and its focus button
  dims everything else. The summary reads "N errors from X of Y rules".
  With no rule enabled the panel says so and how to turn rules on.
- Changes layer, removed items: drawn where they were, at 0.45 opacity,
  struck through, minus badge — no hue. One overlay owns the ring at a
  time: changes, then issues.
- Edge priority, high to low: selected → diff → cycle → cycle focus quiet
  → violation → incident to hover or selection → focus quiet →
  cross-boundary filter quiet → normal.
- Level of detail: below 55% zoom, descriptions and relationship labels
  hide so a dense model reads as structure. View options turn
  descriptions and technology off for good.
- Drill view card counts read like a C4 key: "3 containers, 4
  neighbours, 7 relationships".
- Edge labels sit on a canvas-coloured chip at ELK's label position; the
  chip is a button that selects the edge.
- Reload error: banner with what failed, a `file:line:col` link to where
  the parser stopped, the message and a hint; the last good model stays
  on screen, greyed.
- Find (⌘K or /): elements, boundaries and relationships, grouped by C4
  type with the match highlighted and where each sits. ↵ opens the
  boundaries it needs, selects it and zooms to it; ⇧↵ also focuses on
  its neighbours. A relationship opens at its source.
- Export: SVG built from the laid-out nodes and edges (vector, real
  text, no rendering library) and PNG rendered from it at 2×. It draws
  the current view and layer, badges included, without selection or
  hover.

## Copy

English, sentence case, terse, no "!", no marketing words. One noun per
concept: element, relationship, boundary, view, issue, change. Counts agree
everywhere; plurals are correct.

## Banned (AI-UI tells)

Purple/indigo or gradients · glow · glass/blur panels · emoji icons ·
coloured left-border stripe cards · KPI tiles · cards inside cards · pill
badges on everything · pulsing "live" dots · hover lift on nodes · default
dot grid · pure-black dark theme · untouched xyflow controls.

## The three view modes

- **Drill** — one level at a time; opening a boundary replaces the canvas.
  Inside a boundary the view is a C4 container (or component) diagram:
  the boundary as a frame around its children, plus every person and
  system outside it that one of them talks to, represented at the level
  next to the frame. Relationships between two outsiders are left out.
- **Expand** — boundaries open inline, siblings stay visible. For tracing a
  dependency across boundaries without losing context.
- **Flat** — everything expanded. For an overview.

All three run ELK `layered` with orthogonal routing; edge routes and label
positions come from ELK in root coordinates (`elk.json.edgeCoords: ROOT`)
and are drawn with 8px rounded bends. "Curved" in view settings switches
to bezier edges.

## Relationship aggregation

Each relationship attaches to the deepest **visible** node on both ends.
`customer → landing_app` shows as `Customer → Platform` while the platform
is collapsed and as `Customer → Landing App` once it is open. A
relationship whose both ends land in the same node is hidden — it shows up
inside that boundary. Direction is kept: A → B and B → A are two edges.
The underlying relationships travel with the edge, so the inspector lists
each one with its source link.

## Process

1. Check changes on real fixtures (`examples/*`), not invented data.
2. Every UI PR attaches screenshots: light, dark, narrow (< 900px), each
   layer on.
3. Agent-made UI: the agent screenshots its own output and checks it
   against this file before handing over.

## Out of scope

- Editing the model on canvas — the source file is the authority.
- ArchiMate, Deployment view, UML, BPMN.
- Saved manual node positions — layout is deterministic from the model.
