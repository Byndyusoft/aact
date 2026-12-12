<script lang="ts">
  import { setContext, untrack, type Snippet } from "svelte";

  import { SvelteFlow, SvelteFlowProvider, type Node, type Edge } from "@xyflow/svelte";
  import "@xyflow/svelte/dist/style.css";

  import BoundaryNode from "./BoundaryNode.svelte";
  import C4Edge from "./C4Edge.svelte";
  import C4Node from "./C4Node.svelte";
  import Icon from "./Icon.svelte";
  import Legend from "./Legend.svelte";
  import ZoomBar from "./ZoomBar.svelte";
  import {
    decorateEdges,
    decorateNodes,
    legendRows,
    relationKey,
    viewCounts,
    viewTitle,
    type EdgeFilter,
    type ViewMode,
  } from "./decorate.ts";
  import {
    boundaryTypeLine,
    childCountLabel,
    elementTypeLine,
    layoutFlat,
    layoutNested,
    layoutScope,
    sliceModel,
    type EdgeData,
    type RelationRef,
  } from "./layout.ts";
  import type { IconName } from "./icons.ts";
  import type {
    BreadcrumbEntry,
    ChangeAction,
    ChangeSeverity,
    DiffChange,
    Element,
    Boundary,
    ModelIssue,
    ModelEnvelope,
    ServerMessage,
    SourceLocation,
    ViewError,
  } from "./types.ts";
  import { VIEW_ACTIONS, type ViewActions } from "./actions.ts";

  type EdgeStyle = "routed" | "curved";
  type ThemePref = "system" | "light" | "dark";
  type Popover = "view" | "help" | null;

  // Personal preferences with no model coupling survive reloads.
  const store = {
    get: (key: string): string | null =>
      typeof localStorage === "undefined" ? null : localStorage.getItem(`aact-view:${key}`),
    set: (key: string, value: string): void => {
      if (typeof localStorage !== "undefined") localStorage.setItem(`aact-view:${key}`, value);
    },
  };
  // "bezier" is the pre-redesign name of the curved style.
  const initialEdgeStyle: EdgeStyle = ["curved", "bezier"].includes(store.get("edge-style") ?? "")
    ? "curved"
    : "routed";
  const initialTheme = (store.get("theme") as ThemePref | null) ?? "system";

  let envelope = $state<ModelEnvelope | null>(null);
  let updatedAt = $state<Date | null>(null);
  let mode = $state<ViewMode>("drill");
  let edgeStyle = $state<EdgeStyle>(initialEdgeStyle);
  let edgeFilter = $state<EdgeFilter>(store.get("edge-filter") === "cross-boundary" ? "cross-boundary" : "all");
  let layerOn = $state<boolean>(store.get("analyze") === "on");
  let legendOpen = $state<boolean>(store.get("legend") !== "closed");
  let themePref = $state<ThemePref>(initialTheme);
  let systemDark = $state<boolean>(
    typeof matchMedia !== "undefined" && matchMedia("(prefers-color-scheme: dark)").matches,
  );
  let popover = $state<Popover>(null);
  let breadcrumb = $state<BreadcrumbEntry[]>([{ kind: "landscape" }]);
  let expanded = $state<Set<string>>(new Set());
  let selected = $state<
    | { kind: "element"; name: string }
    | { kind: "boundary"; name: string }
    | { kind: "edge"; id: string }
    | null
  >(null);
  let focus = $state(false);
  let hoveredNodeId = $state<string | null>(null);
  let nodes = $state<Node[]>([]);
  let edges = $state<Edge[]>([]);
  let status = $state<"connecting" | "live" | "lost" | "error">("connecting");
  let loadError = $state<ViewError | null>(null);
  let layoutError = $state<ViewError | null>(null);
  let viewportWidth = $state<number>(typeof innerWidth === "undefined" ? 1440 : innerWidth);
  const wide = $derived(viewportWidth >= 900);

  const nodeTypes = {
    element: C4Node,
    person: C4Node,
    database: C4Node,
    queue: C4Node,
    boundary: BoundaryNode,
  } as const;
  const edgeTypes = { c4: C4Edge } as const;

  // ---------------------------------------------------------------- theme
  const theme = $derived<"light" | "dark">(
    themePref === "system" ? (systemDark ? "dark" : "light") : themePref,
  );
  $effect(() => {
    document.documentElement.dataset.theme = theme;
  });
  $effect(() => {
    const mq = matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent): void => {
      systemDark = event.matches;
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  });
  const NEXT_THEME: Record<ThemePref, ThemePref> = { system: "light", light: "dark", dark: "system" };
  const THEME_ICON: Record<ThemePref, IconName> = { system: "monitor", light: "sun", dark: "moon" };
  const cycleTheme = (): void => {
    themePref = NEXT_THEME[themePref];
    store.set("theme", themePref);
  };

  // ---------------------------------------------------------------- data
  const clientError = (error: unknown): ViewError => ({
    message: error instanceof Error ? error.message : String(error),
    source: envelope?.meta.source ?? null,
    configPath: envelope?.meta.configPath ?? null,
    durationMs: 0,
    at: new Date().toISOString(),
  });

  // Re-layout whenever model, mode, breadcrumb, or expanded set changes.
  $effect(() => {
    if (!envelope) return;
    const model = envelope.data.model;
    // Read once per layout: resizing the window shouldn't re-run ELK.
    const canvasAspect = untrack(() =>
      Math.max(viewportWidth - (wide ? 384 : 64), 320) /
        Math.max(innerHeight - (viewportWidth >= 1280 ? 160 : 352), 240),
    );
    let cancelled = false;
    const run = async (): Promise<void> => {
      const result =
        mode === "drill"
          ? await layoutScope(sliceModel(model, breadcrumb), canvasAspect)
          : mode === "expand"
            ? await layoutNested(model, expanded, canvasAspect)
            : await layoutFlat(model, canvasAspect);
      if (cancelled) return;
      nodes = result.nodes;
      edges = result.edges;
      layoutError = null;
      if (!loadError && status === "error") status = "live";
    };
    void run().catch((error: unknown) => {
      if (cancelled) return;
      layoutError = clientError(error);
      status = "error";
    });
    return () => {
      cancelled = true;
    };
  });

  const readSessionToken = (): string | null => {
    if (typeof location === "undefined") return null;
    const url = new URL(location.href);
    const token = url.searchParams.get("token");
    if (token) {
      url.searchParams.delete("token");
      history.replaceState(history.state, "", `${url.pathname}${url.search}${url.hash}`);
    }
    return token;
  };
  const sessionToken = readSessionToken();
  const withSessionToken = (path: string): string =>
    sessionToken ? `${path}?token=${encodeURIComponent(sessionToken)}` : path;

  const fetchModel = async (): Promise<ModelEnvelope> => {
    const res = await fetch(withSessionToken("/api/model"));
    if (!res.ok) throw new Error(`/api/model returned ${res.status}`);
    return (await res.json()) as ModelEnvelope;
  };

  let diffAutoModeApplied = false;
  const acceptEnvelope = (env: ModelEnvelope): void => {
    envelope = env;
    updatedAt = new Date();
    if (!diffAutoModeApplied && env.data.diff) {
      mode = "flat";
      selected = null;
      breadcrumb = [{ kind: "landscape" }];
      layerOn = true;
      diffAutoModeApplied = true;
    }
  };

  const wsUrl = (() => {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${location.host}${withSessionToken("/api/ws")}`;
  })();

  const connect = (): void => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      if (!loadError && !layoutError) status = "live";
    });
    ws.addEventListener("message", (ev) => {
      try {
        const payload = JSON.parse(ev.data) as ServerMessage;
        if (payload.type === "model-update") {
          acceptEnvelope(payload.envelope);
          loadError = null;
          if (!layoutError) status = "live";
        }
        if (payload.type === "model-error") {
          loadError = payload.error;
          status = "error";
        }
      } catch {
        // ignore malformed payloads — server won't emit any
      }
    });
    ws.addEventListener("close", () => {
      status = "lost";
      setTimeout(connect, 1000);
    });
    ws.addEventListener("error", () => ws.close());
  };

  void fetchModel()
    .then((env) => {
      acceptEnvelope(env);
      loadError = null;
      connect();
    })
    .catch((error: unknown) => {
      loadError = clientError(error);
      status = "error";
      connect();
    });

  // ---------------------------------------------------------------- actions
  const selectElement = (name: string): void => {
    selected = { kind: "element", name };
  };
  const clearSelection = (): void => {
    selected = null;
    focus = false;
  };

  const actions: ViewActions = {
    selectElement,
    selectBoundary: (name) => {
      selected = { kind: "boundary", name };
    },
    enterBoundary: (name, label) => {
      if (mode !== "drill") return;
      breadcrumb = [...breadcrumb, { kind: "boundary", name, label }];
      clearSelection();
    },
    toggleBoundary: (name) => {
      if (mode !== "expand") return;
      const next = new Set(expanded);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      expanded = next;
    },
    selectEdge: (id) => {
      selected = { kind: "edge", id };
    },
  };
  setContext(VIEW_ACTIONS, actions);

  const onnodeclick = ({ node }: { node: Node }): void => {
    const name = String(node.data.name);
    if (node.type === "boundary") actions.selectBoundary(name);
    else selectElement(name);
  };
  const onedgeclick = ({ edge }: { edge: Edge }): void => actions.selectEdge(edge.id);
  const onpaneclick = (): void => {
    clearSelection();
    popover = null;
  };
  const onnodepointerenter = ({ node }: { node: Node }): void => {
    hoveredNodeId = node.id;
  };
  const onnodepointerleave = (): void => {
    hoveredNodeId = null;
  };

  const breadcrumbClick = (index: number): void => {
    breadcrumb = breadcrumb.slice(0, index + 1);
    clearSelection();
  };
  const upOneLevel = (): void => {
    if (breadcrumb.length > 1) breadcrumbClick(breadcrumb.length - 2);
  };

  const setMode = (next: ViewMode): void => {
    mode = next;
    // Mode change resets selection / breadcrumb so users don't
    // chase the wrong context when switching strategies.
    clearSelection();
    if (next === "drill") breadcrumb = [{ kind: "landscape" }];
    if (next === "expand") expanded = new Set();
  };
  const collapseAll = (): void => {
    expanded = new Set();
  };
  const expandAll = (): void => {
    if (envelope) expanded = new Set(Object.keys(envelope.data.model.boundaries));
  };

  const setEdgeStyle = (next: EdgeStyle): void => {
    edgeStyle = next;
    store.set("edge-style", next);
  };
  const setEdgeFilter = (next: EdgeFilter): void => {
    edgeFilter = next;
    store.set("edge-filter", next);
  };
  const setLayer = (next: boolean): void => {
    layerOn = next;
    store.set("analyze", next ? "on" : "off");
  };
  const toggleLegend = (): void => {
    legendOpen = !legendOpen;
    store.set("legend", legendOpen ? "open" : "closed");
  };
  const togglePopover = (which: Exclude<Popover, null>): void => {
    popover = popover === which ? null : which;
  };

  /**
   * Global keyboard shortcuts — single key, no chord. Zoom keys live
   * in ZoomBar.svelte. Shortcuts no-op while typing into a control.
   */
  const isEditableTarget = (event: KeyboardEvent): boolean => {
    const target = event.target as HTMLElement | null;
    if (!target) return false;
    if (target.isContentEditable) return true;
    return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
  };
  const onGlobalKeyDown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditableTarget(event)) return;
    const handled = ((): boolean => {
      switch (event.key) {
        case "1":
          setMode("drill");
          return true;
        case "2":
          setMode("expand");
          return true;
        case "3":
          setMode("flat");
          return true;
        case "a":
        case "A":
          setLayer(!layerOn);
          return true;
        case "?":
          togglePopover("help");
          return true;
        case "Backspace":
          if (mode !== "drill" || breadcrumb.length < 2) return false;
          upOneLevel();
          return true;
        case "Escape":
          if (popover) popover = null;
          else if (selected) clearSelection();
          else if (layerOn) setLayer(false);
          else return false;
          return true;
        default:
          return false;
      }
    })();
    if (handled) event.preventDefault();
  };

  // ---------------------------------------------------------------- derived
  const model = $derived(envelope?.data.model ?? null);
  const selectedElement = $derived<Element | null>(
    selected?.kind === "element" && model ? (model.elements[selected.name] ?? null) : null,
  );
  const selectedBoundary = $derived<Boundary | null>(
    selected?.kind === "boundary" && model ? (model.boundaries[selected.name] ?? null) : null,
  );
  const selectedEdge = $derived.by<Edge | null>(() => {
    const sel = selected;
    return sel?.kind === "edge" ? (edges.find((e) => e.id === sel.id) ?? null) : null;
  });
  const selectedNodeId = $derived<string | null>(
    selected?.kind === "element"
      ? `e:${selected.name}`
      : selected?.kind === "boundary"
        ? `b:${selected.name}`
        : null,
  );

  const parentOf = $derived.by<Map<string, Boundary>>(() => {
    const out = new Map<string, Boundary>();
    for (const b of Object.values(model?.boundaries ?? {})) {
      for (const n of b.elementNames) out.set(n, b);
      for (const n of b.boundaryNames) out.set(n, b);
    }
    return out;
  });

  interface RelationRow {
    readonly other: string;
    readonly description?: string;
    readonly technology?: string;
  }
  const outgoing = $derived<readonly RelationRow[]>(
    selectedElement
      ? selectedElement.relations.map((r) => ({
          other: r.to,
          description: r.description,
          technology: r.technology,
        }))
      : [],
  );
  const incoming = $derived<readonly RelationRow[]>(
    selectedElement && model
      ? Object.values(model.elements).flatMap((el) =>
          el.relations
            .filter((r) => r.to === selectedElement.name)
            .map((r) => ({ other: el.name, description: r.description, technology: r.technology })),
        )
      : [],
  );
  const issuesFor = (kind: "element" | "boundary", name: string): readonly ModelIssue[] =>
    (envelope?.data.issues ?? []).filter((i) =>
      kind === "element" ? i.element === name : i.boundary === name,
    );

  const analysis = $derived(envelope?.data.analysis ?? null);
  const diffData = $derived(envelope?.data.diff?.data ?? null);
  const diffMode = $derived<boolean>(diffData !== null);
  const cycleMembers = $derived<Set<string>>(
    layerOn && !diffMode && analysis?.cycles.smallest ? new Set(analysis.cycles.smallest) : new Set(),
  );
  const diffMaps = $derived.by(() => {
    const element = new Map<string, ChangeAction>();
    const boundary = new Map<string, ChangeAction>();
    const relation = new Map<string, ChangeAction>();
    if (layerOn) {
      for (const c of diffData?.changes ?? []) {
        if (c.entity === "element") element.set(c.name, c.action);
        else if (c.entity === "boundary") boundary.set(c.name, c.action);
        else if (c.entity === "relation") relation.set(relationKey(c.from, c.to), c.action);
      }
    }
    return { element, boundary, relation };
  });

  const decorationState = $derived({
    selectedNodeId,
    selectedEdgeId: selected?.kind === "edge" ? selected.id : null,
    hoveredNodeId,
    focus,
    edgeFilter,
    cycleMembers,
    elementDiff: diffMaps.element,
    boundaryDiff: diffMaps.boundary,
    relationDiff: diffMaps.relation,
  });
  const decoratedNodes = $derived<Node[]>(decorateNodes(nodes, edges, decorationState));
  const decoratedEdges = $derived<Edge[]>(
    decorateEdges(edges, decorationState).map((e) => ({
      ...e,
      data: { ...e.data, curved: edgeStyle === "curved" },
    })),
  );

  const title = $derived(viewTitle(mode, breadcrumb, model));
  const counts = $derived(viewCounts(nodes, edges));
  const legend = $derived(legendRows(decoratedNodes, decoratedEdges));

  const issueCount = $derived(
    (envelope?.data.issues.length ?? 0) + (analysis?.cycles.count ?? 0),
  );
  const changeCount = $derived(diffData?.changes.length ?? 0);
  const layerBadge = $derived(diffMode ? changeCount : issueCount);
  const inspectorOpen = $derived(Boolean(selected) || layerOn);
  const fitKey = $derived(
    `${mode}|${breadcrumb.map((b) => (b.kind === "boundary" ? b.name : "")).join("/")}|${[...expanded].sort().join(",")}|${Boolean(envelope)}`,
  );
  // The view card sits bottom-left; most diagrams are wider than
  // tall, so reserve its width only when the window is narrow enough
  // for the two to collide.
  const fitPadding = $derived({
    top: "64px",
    right: "32px",
    bottom: viewportWidth >= 1280 ? "48px" : legendOpen ? "240px" : "96px",
    left: "32px",
  });

  const activeError = $derived<ViewError | null>(loadError ?? layoutError);
  const activeErrorTitle = $derived<string>(loadError ? "Reload failed" : "Layout failed");

  // ---------------------------------------------------------------- formatting
  const labelOf = (name: string): string =>
    model?.elements[name]?.label ?? model?.boundaries[name]?.label ?? name;
  const typeOf = (name: string): string => {
    const el = model?.elements[name];
    if (el) return elementTypeLine(el);
    const b = model?.boundaries[name];
    return b ? boundaryTypeLine(b.kind) : "";
  };
  const endpointLabel = (id: string): string => labelOf(id.slice(2));
  const endpointType = (id: string): string => typeOf(id.slice(2));

  const fileName = (file: string): string => file.split("/").pop() ?? file;
  /** Parser messages lead with the absolute path; the banner already
   *  names the file, so shorten it to the file name. */
  const errorMessage = (error: ViewError): string =>
    error.source ? error.message.replaceAll(error.source, fileName(error.source)) : error.message;
  const locText = (loc: SourceLocation): string =>
    `${fileName(loc.file)}:${loc.start.line}:${loc.start.col}`;

  // Translate a SourceLocation into a deep link the OS knows. Vendor
  // schemes match aact's CLI link format so the IDE the user already
  // configured for `aact check` handles the click here too.
  const sourceUrl = (loc: SourceLocation): string => {
    const opener =
      (typeof window !== "undefined" &&
        (window as { __AACT_OPENER__?: string }).__AACT_OPENER__) ||
      "vscode";
    const encodedFile = loc.file
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return `${opener}://file/${encodedFile}:${loc.start.line}:${loc.start.col}`;
  };

  const sentence = (text: string): string =>
    text ? text[0]!.toUpperCase() + text.slice(1) : text;
  const issueText = (issue: ModelIssue): string =>
    issue.message ? sentence(issue.message) : issue.kind;

  const propertyEntries = (
    properties: Readonly<Record<string, string>> | undefined,
  ): readonly (readonly [string, string])[] => Object.entries(properties ?? {});

  const edgeRelations = (edge: Edge): readonly RelationRef[] =>
    (edge.data as EdgeData | undefined)?.relations ?? [];
  const oppositeEdge = $derived<Edge | null>(
    selectedEdge
      ? (edges.find((e) => e.source === selectedEdge.target && e.target === selectedEdge.source) ?? null)
      : null,
  );
  const isDerived = (edge: Edge): boolean =>
    edgeRelations(edge).length > 1 || edge.source.startsWith("b:") || edge.target.startsWith("b:");

  const CHANGE_ICON: Record<ChangeAction, IconName> = {
    added: "plus",
    removed: "minus",
    modified: "tilde",
    renamed: "tilde",
    moved: "tilde",
  };
  const CHANGE_TONE: Record<ChangeAction, string> = {
    added: "add",
    removed: "removed",
    modified: "mod",
    renamed: "mod",
    moved: "mod",
  };
  const changeTitle = (c: DiffChange): string => {
    switch (c.entity) {
      case "element":
      case "boundary":
        return labelOf(c.name);
      case "relation":
        return `${labelOf(c.from)} → ${labelOf(c.to)}`;
      case "workspace":
        return "Workspace";
    }
  };
  const changeSubtitle = (c: DiffChange): string => {
    const what =
      c.entity === "relation" ? "Relationship" : c.entity === "workspace" ? "Workspace" : sentence(c.entity === "boundary" ? "boundary" : "element");
    if (c.action === "renamed" && "previousName" in c && c.previousName) {
      return `Renamed from ${c.previousName}`;
    }
    if (c.action === "modified" && c.fields.length) {
      return `${sentence([...new Set(c.fields.map((f) => fieldName(f.field)))].join(", "))} changed`;
    }
    return `${what} ${c.action}`;
  };
  /** `workspace.description` → "description", `elementNames` → "element names". */
  const fieldName = (field: string): string =>
    (field.split(".").pop() ?? field).replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
  const SEVERITIES: readonly ChangeSeverity[] = ["structural", "semantic", "cosmetic"];
  const changesBySeverity = $derived(
    SEVERITIES.map((severity) => ({
      severity,
      changes: (diffData?.changes ?? []).filter((c) => c.severity === severity),
    })).filter((g) => g.changes.length),
  );

  const statusText = $derived.by(() => {
    if (status === "lost") return "Reconnecting…";
    if (status === "connecting") return "Connecting…";
    if (status === "error") return activeErrorTitle;
    return updatedAt ? `Updated ${updatedAt.toLocaleTimeString([], { hour12: false })}` : "";
  });

  const SHORTCUTS: readonly (readonly [string, string])[] = [
    ["1 2 3", "Drill, Expand, Flat"],
    ["A", "Toggle the layer panel"],
    ["F", "Fit view"],
    ["+ −", "Zoom in, out"],
    ["Backspace", "Up one level"],
    ["Esc", "Clear selection"],
    ["?", "This list"],
  ];
</script>

<svelte:window onkeydown={onGlobalKeyDown} bind:innerWidth={viewportWidth} />

<svelte:head>
  <title>{model?.workspace?.name ? `${model.workspace.name} — aact view` : "aact view"}</title>
</svelte:head>

{#snippet iconButton(icon: IconName, label: string, onclick: () => void, options: { active?: boolean; badge?: number; pressed?: boolean; expanded?: boolean } = {})}
  <button
    type="button"
    class="icon-btn"
    class:active={options.active}
    title={label}
    aria-label={label}
    aria-pressed={options.pressed}
    aria-expanded={options.expanded}
    {onclick}
  >
    <Icon name={icon} />
    {#if options.badge}<span class="count" class:tone-mod={diffMode}>{options.badge}</span>{/if}
  </button>
{/snippet}

{#snippet relationList(rows: readonly RelationRow[])}
  <ul class="rows">
    {#each rows as row, i (i)}
      <li>
        <button type="button" class="row-btn" onclick={() => selectElement(row.other)}>
          <span class="row-head"><span class="row-name">{labelOf(row.other)}</span><span class="row-type">[{typeOf(row.other)}]</span></span>
          {#if row.description || row.technology}
            <span class="row-sub">{row.description ?? ""}{row.technology ? ` [${row.technology}]` : ""}</span>
          {/if}
        </button>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet issueList(issues: readonly ModelIssue[])}
  <ul class="rows">
    {#each issues as issue, i (i)}
      <li class="issue">
        <span class="issue-icon"><Icon name="err" /></span>
        <span>
          <span class="issue-text">{issueText(issue)}</span>
          <span class="row-sub mono">{issue.kind}</span>
        </span>
      </li>
    {/each}
  </ul>
{/snippet}

{#snippet sourceLink(loc: SourceLocation | undefined)}
  {#if loc}<a class="mono link" href={sourceUrl(loc)} title="Open in editor">{locText(loc)}</a>{/if}
{/snippet}

{#snippet inspectorHead(kicker: string, heading: string, extra?: Snippet)}
  <div class="insp-head">
    <div class="insp-titles">
      <div class="kicker">{kicker}</div>
      <h2>{heading}</h2>
    </div>
    <div class="insp-actions">
      {@render extra?.()}
      {@render iconButton("x", "Close (Esc)", () => (selected ? clearSelection() : setLayer(false)))}
    </div>
  </div>
{/snippet}

<div class="app">
  <header class="topbar">
    <div class="brand">
      <span class="logo"><Icon name="logo" /></span>
      <span class="product">aact</span>
      {#if model?.workspace?.name}
        <span class="slash" aria-hidden="true">/</span>
        <span class="workspace" title={model.workspace.description ?? ""}>{model.workspace.name}</span>
      {/if}
      <span class="status status-{status}" role="status">
        {#if status !== "live"}<span class="dot" aria-hidden="true"></span>{/if}
        {statusText}
      </span>
    </div>

    <div class="modes" role="radiogroup" aria-label="View mode">
      {#each [["drill", "Drill", "1", "Open one boundary at a time"], ["expand", "Expand", "2", "Open boundaries in place"], ["flat", "Flat", "3", "Every level at once"]] as [key, text, hotkey, hint] (key)}
        <button
          type="button"
          role="radio"
          aria-checked={mode === key}
          class:on={mode === key}
          title="{hint} ({hotkey})"
          onclick={() => setMode(key as ViewMode)}
        >{text}</button>
      {/each}
    </div>

    <div class="tools">
      {@render iconButton("layers", diffMode ? "Changes (A)" : "Analysis: issues and cycles (A)", () => setLayer(!layerOn), { active: layerOn, pressed: layerOn, badge: layerBadge })}
      <div class="pop-anchor">
        {@render iconButton("sliders", "View options", () => togglePopover("view"), { active: popover === "view", expanded: popover === "view" })}
        {#if popover === "view"}
          <div class="popover" role="dialog" aria-label="View options">
            <div class="pop-group" role="radiogroup" aria-label="Relationship lines">
              <div class="pop-title">Relationship lines</div>
              {#each [["routed", "Routed"], ["curved", "Curved"]] as [key, text] (key)}
                <label class="pop-row"><input type="radio" name="edge-style" checked={edgeStyle === key} onchange={() => setEdgeStyle(key as EdgeStyle)} />{text}</label>
              {/each}
            </div>
            <div class="pop-group" role="radiogroup" aria-label="Relationships shown">
              <div class="pop-title">Emphasis</div>
              {#each [["all", "All relationships"], ["cross-boundary", "Cross-boundary only"]] as [key, text] (key)}
                <label class="pop-row"><input type="radio" name="edge-filter" checked={edgeFilter === key} onchange={() => setEdgeFilter(key as EdgeFilter)} />{text}</label>
              {/each}
            </div>
          </div>
        {/if}
      </div>
      {@render iconButton(THEME_ICON[themePref], `Theme: ${themePref} (click for ${NEXT_THEME[themePref]})`, cycleTheme)}
      <div class="pop-anchor">
        {@render iconButton("help", "Shortcuts (?)", () => togglePopover("help"), { active: popover === "help", expanded: popover === "help" })}
        {#if popover === "help"}
          <div class="popover" role="dialog" aria-label="Keyboard shortcuts">
            <div class="pop-title">Keyboard</div>
            <dl class="keys">
              {#each SHORTCUTS as [keys, what] (keys)}
                <dt>{#each keys.split(" ") as k (k)}<kbd>{k}</kbd>{/each}</dt>
                <dd>{what}</dd>
              {/each}
            </dl>
            <div class="pop-note">Double-click a boundary to open it.</div>
          </div>
        {/if}
      </div>
    </div>
  </header>

  <main class:with-inspector={inspectorOpen}>
    <div class="canvas" class:stale={Boolean(loadError)}>
      <SvelteFlowProvider>
        <SvelteFlow
          nodes={decoratedNodes}
          edges={decoratedEdges}
          {nodeTypes}
          {edgeTypes}
          {onnodeclick}
          {onedgeclick}
          {onpaneclick}
          {onnodepointerenter}
          {onnodepointerleave}
          colorMode={theme}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          panOnDrag
          zoomOnDoubleClick={false}
          minZoom={0.1}
          maxZoom={2}
          proOptions={{ hideAttribution: true }}
        >
          <ZoomBar {fitKey} padding={fitPadding} />
        </SvelteFlow>
      </SvelteFlowProvider>

      <div class="canvas-top">
        {#if mode === "drill" && breadcrumb.length > 1}
          <nav class="crumbs" aria-label="Breadcrumb">
            {@render iconButton("back", "Up one level (Backspace)", upOneLevel)}
            {#each breadcrumb as crumb, i (i)}
              {#if i > 0}<Icon name="chevright" size={12} />{/if}
              {#if i === breadcrumb.length - 1}
                <span class="crumb current" aria-current="page">{crumb.kind === "landscape" ? "Landscape" : crumb.label}</span>
              {:else}
                <button type="button" class="crumb" onclick={() => breadcrumbClick(i)}>{crumb.kind === "landscape" ? "Landscape" : crumb.label}</button>
              {/if}
            {/each}
          </nav>
        {:else if mode === "expand"}
          <div class="crumbs">
            {@render iconButton("expand", "Expand all", expandAll)}
            {@render iconButton("shrink", "Collapse all", collapseAll)}
          </div>
        {/if}
      </div>

      {#if activeError}
        <div class="banner" role="alert">
          <span class="banner-icon"><Icon name="err" /></span>
          <div class="banner-body">
            <div class="banner-title">{activeErrorTitle}{#if activeError.source}<span class="mono banner-file">{fileName(activeError.source)}</span>{/if}</div>
            <p class="banner-msg">{errorMessage(activeError)}</p>
            <div class="banner-hint">{loadError ? "The diagram shows the last model that loaded. Fix the file and save; the view reloads on its own." : "The model loaded but could not be laid out."}</div>
          </div>
        </div>
      {/if}

      <section class="viewcard" aria-label="View and legend">
        <div class="vc-head">
          <div class="vc-titles">
            <h1>{title}</h1>
            <div class="vc-counts">{counts}</div>
          </div>
          {@render iconButton(legendOpen ? "chevdown" : "chevup", legendOpen ? "Hide legend" : "Show legend", toggleLegend, { expanded: legendOpen })}
        </div>
        {#if legendOpen && legend.length}
          <Legend rows={legend} />
        {/if}
      </section>
    </div>

    {#if inspectorOpen}
      <aside class="inspector" aria-label="Inspector">
        {#if selectedElement}
          {@const el = selectedElement}
          {@const parent = parentOf.get(el.name)}
          {@const issues = issuesFor("element", el.name)}
          {#snippet elementActions()}
            {@render iconButton("focus", focus ? "Show everything" : "Focus on neighbours", () => (focus = !focus), { active: focus, pressed: focus })}
            {#if el.sourceLocation}
              <a class="icon-btn" href={sourceUrl(el.sourceLocation)} title="Open in editor" aria-label="Open in editor"><Icon name="ext" /></a>
            {/if}
          {/snippet}
          {@render inspectorHead(elementTypeLine(el), el.label, elementActions)}
          {#if el.description}<p class="desc">{el.description}</p>{/if}
          <dl class="fields">
            {#if parent}
              <dt>Boundary</dt>
              <dd><button type="button" class="link-btn" onclick={() => actions.selectBoundary(parent.name)}>{parent.label}</button></dd>
            {/if}
            {#if el.sourceLocation}
              <dt>Source</dt>
              <dd>{@render sourceLink(el.sourceLocation)}</dd>
            {/if}
            {#if el.tags.length}
              <dt>Tags</dt>
              <dd>{el.tags.join(", ")}</dd>
            {/if}
            {#each propertyEntries(el.properties) as [key, value] (key)}
              <dt class="mono">{key}</dt>
              <dd>{value}</dd>
            {/each}
          </dl>
          {#if outgoing.length}
            <h3>Outgoing <span class="n">{outgoing.length}</span></h3>
            {@render relationList(outgoing)}
          {/if}
          {#if incoming.length}
            <h3>Incoming <span class="n">{incoming.length}</span></h3>
            {@render relationList(incoming)}
          {/if}
          {#if issues.length}
            <h3>Issues <span class="n">{issues.length}</span></h3>
            {@render issueList(issues)}
          {/if}
        {:else if selectedBoundary}
          {@const b = selectedBoundary}
          {@const issues = issuesFor("boundary", b.name)}
          {#snippet boundaryActions()}
            {#if mode === "drill" && nodes.some((n) => n.id === `b:${b.name}`)}
              {@render iconButton("enter", "Open (double-click)", () => actions.enterBoundary(b.name, b.label))}
            {:else if mode === "expand"}
              {@render iconButton(expanded.has(b.name) ? "shrink" : "expand", expanded.has(b.name) ? "Collapse" : "Expand", () => actions.toggleBoundary(b.name, b.label))}
            {/if}
            {#if b.sourceLocation}
              <a class="icon-btn" href={sourceUrl(b.sourceLocation)} title="Open in editor" aria-label="Open in editor"><Icon name="ext" /></a>
            {/if}
          {/snippet}
          {@render inspectorHead(`${boundaryTypeLine(b.kind)} boundary`, b.label, boundaryActions)}
          {#if b.description}<p class="desc">{b.description}</p>{/if}
          <dl class="fields">
            <dt>Contains</dt>
            <dd>{childCountLabel(b.kind, b.elementNames.length + b.boundaryNames.length)}</dd>
            {#if b.sourceLocation}
              <dt>Source</dt>
              <dd>{@render sourceLink(b.sourceLocation)}</dd>
            {/if}
            {#if b.tags.length}
              <dt>Tags</dt>
              <dd>{b.tags.join(", ")}</dd>
            {/if}
            {#each propertyEntries(b.properties) as [key, value] (key)}
              <dt class="mono">{key}</dt>
              <dd>{value}</dd>
            {/each}
          </dl>
          {#if b.elementNames.length}
            <h3>Elements <span class="n">{b.elementNames.length}</span></h3>
            {@render relationList(b.elementNames.map((n) => ({ other: n })))}
          {/if}
          {#if issues.length}
            <h3>Issues <span class="n">{issues.length}</span></h3>
            {@render issueList(issues)}
          {/if}
        {:else if selectedEdge}
          {@const e = selectedEdge}
          {@const rels = edgeRelations(e)}
          {@render inspectorHead(isDerived(e) ? "Relationship, derived" : "Relationship", `${endpointLabel(e.source)} → ${endpointLabel(e.target)}`)}
          <dl class="fields">
            <dt>From</dt>
            <dd>{endpointLabel(e.source)} <span class="row-type">[{endpointType(e.source)}]</span></dd>
            <dt>To</dt>
            <dd>{endpointLabel(e.target)} <span class="row-type">[{endpointType(e.target)}]</span></dd>
          </dl>
          <h3>{isDerived(e) ? "Underlying relationships" : "Relationship"} <span class="n">{rels.length}</span></h3>
          <ul class="rows">
            {#each rels as r, i (i)}
              <li class="rel">
                <span class="row-head"><span class="row-name">{labelOf(r.from)} → {labelOf(r.to)}</span></span>
                <span class="row-sub rel-sub">
                  <span>{r.description ?? ""}{r.technology ? ` [${r.technology}]` : ""}</span>
                  {@render sourceLink(r.sourceLocation)}
                </span>
              </li>
            {/each}
          </ul>
          {#if oppositeEdge}
            <h3>Opposite direction <span class="n">{edgeRelations(oppositeEdge).length}</span></h3>
            <ul class="rows">
              {#each edgeRelations(oppositeEdge) as r, i (i)}
                <li class="rel">
                  <span class="row-head"><span class="row-name">{labelOf(r.from)} → {labelOf(r.to)}</span></span>
                  <span class="row-sub rel-sub">
                    <span>{r.description ?? ""}{r.technology ? ` [${r.technology}]` : ""}</span>
                    {@render sourceLink(r.sourceLocation)}
                  </span>
                </li>
              {/each}
            </ul>
          {/if}
        {:else if diffData}
          {@render inspectorHead("Layer", "Changes")}
          <p class="summary">{diffData.summary.headline}</p>
          {#each changesBySeverity as group (group.severity)}
            <h3>{sentence(group.severity)} <span class="n">{group.changes.length}</span></h3>
            <ul class="rows">
              {#each group.changes as c (c.address)}
                <li class="change">
                  <span class="change-icon tone-{CHANGE_TONE[c.action]}"><Icon name={CHANGE_ICON[c.action]} /></span>
                  <span>
                    {#if c.entity === "element"}
                      <button type="button" class="link-btn row-name" onclick={() => selectElement(c.name)}>{changeTitle(c)}</button>
                    {:else}
                      <span class="row-name">{changeTitle(c)}</span>
                    {/if}
                    <span class="row-sub">{changeSubtitle(c)}</span>
                  </span>
                </li>
              {/each}
            </ul>
          {/each}
        {:else if analysis}
          {@const issues = envelope?.data.issues ?? []}
          {@render inspectorHead("Layer", "Analysis")}
          <p class="summary">
            {analysis.elementsCount}&nbsp;elements, {analysis.relationsByStyle.sync + analysis.relationsByStyle.async + analysis.relationsByStyle.unspecified}&nbsp;relationships.
            {analysis.cycles.count ? `${analysis.cycles.count} dependency ${analysis.cycles.count === 1 ? "cycle" : "cycles"}.` : "No cycles."}
            {issues.length ? `${issues.length} loader ${issues.length === 1 ? "issue" : "issues"}.` : ""}
          </p>
          {#if analysis.cycles.smallest}
            <h3>Smallest cycle <span class="n">{analysis.cycles.smallest.length}</span></h3>
            <ol class="cycle">
              {#each analysis.cycles.smallest as name, i (i)}
                <li><button type="button" class="link-btn" onclick={() => selectElement(name)}>{labelOf(name)}</button></li>
              {/each}
            </ol>
          {/if}
          {#if issues.length}
            <h3>Loader issues <span class="n">{issues.length}</span></h3>
            {@render issueList(issues)}
          {/if}
          {#if analysis.fanIn.length}
            <h3>Most depended on</h3>
            <dl class="metrics">
              {#each analysis.fanIn as it (it.name)}<dt>{labelOf(it.name)}</dt><dd>{it.count}</dd>{/each}
            </dl>
          {/if}
          {#if analysis.fanOut.length}
            <h3>Most dependencies</h3>
            <dl class="metrics">
              {#each analysis.fanOut as it (it.name)}<dt>{labelOf(it.name)}</dt><dd>{it.count}</dd>{/each}
            </dl>
          {/if}
          <h3>Relationship style</h3>
          <dl class="metrics">
            <dt>Synchronous</dt><dd>{analysis.relationsByStyle.sync}</dd>
            <dt>Asynchronous</dt><dd>{analysis.relationsByStyle.async}</dd>
            <dt>Not specified</dt><dd>{analysis.relationsByStyle.unspecified}</dd>
          </dl>
        {/if}
      </aside>
    {/if}
  </main>

  <!-- Arrowheads per edge tone; markers don't inherit stroke. -->
  <svg class="defs" aria-hidden="true" width="0" height="0">
    <defs>
      {#each ["faint", "normal", "strong", "accent", "err", "add", "mod"] as tone (tone)}
        <marker id="aact-arrow-{tone}" markerUnits="userSpaceOnUse" markerWidth="9" markerHeight="8" refX="9" refY="4" orient="auto">
          <path d="M0 0 L9 4 L0 8 Z" class="arrow arrow-{tone}" />
        </marker>
      {/each}
    </defs>
  </svg>
</div>

<style>
  .app {
    display: grid;
    grid-template-rows: 48px 1fr;
    height: 100vh;
  }

  /* ------------------------------------------------ top bar */
  .topbar {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 16px;
    padding: 0 12px 0 16px;
    background: var(--panel);
    border-bottom: 1px solid var(--line);
    min-width: 0;
  }
  .brand {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .logo {
    color: var(--text);
  }
  .product {
    font-weight: 600;
  }
  .slash {
    color: var(--strong);
  }
  .workspace {
    font-weight: 500;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .status {
    margin-left: 8px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .status .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  .status-lost,
  .status-connecting {
    color: var(--warn);
  }
  .status-error {
    color: var(--err);
  }
  .modes {
    display: flex;
    gap: 2px;
    padding: 2px;
    height: var(--ctrl-h);
    box-sizing: border-box;
    background: var(--hover);
    border-radius: 6px;
  }
  .modes button {
    all: unset;
    box-sizing: border-box;
    height: 24px;
    padding: 0 12px;
    display: inline-flex;
    align-items: center;
    border-radius: var(--r-ctrl);
    color: var(--text2);
    cursor: pointer;
  }
  .modes button:hover {
    color: var(--text);
  }
  .modes button.on {
    background: var(--panel);
    color: var(--text);
    font-weight: 500;
    box-shadow: 0 0 0 1px var(--line);
  }
  .modes button:focus-visible {
    outline: 2px solid var(--accent);
  }
  .tools {
    justify-self: end;
    display: flex;
    align-items: center;
    gap: 4px;
  }

  /* ------------------------------------------------ shared controls */
  .icon-btn {
    all: unset;
    position: relative;
    box-sizing: border-box;
    width: var(--ctrl-h);
    height: var(--ctrl-h);
    display: inline-grid;
    place-items: center;
    flex: none;
    border-radius: var(--r-ctrl);
    color: var(--text2);
    cursor: pointer;
  }
  .icon-btn:hover {
    background: var(--hover);
    color: var(--text);
  }
  .icon-btn.active {
    background: var(--active);
    color: var(--text);
  }
  .icon-btn:focus-visible {
    outline: 2px solid var(--accent);
  }
  .count {
    position: absolute;
    right: -2px;
    top: -2px;
    min-width: 16px;
    height: 16px;
    box-sizing: border-box;
    padding: 0 4px;
    border-radius: 8px;
    background: var(--err);
    color: var(--on-status);
    font-size: 11px;
    line-height: 16px;
    font-weight: 600;
    text-align: center;
    font-variant-numeric: tabular-nums;
  }
  .count.tone-mod {
    background: var(--mod);
  }
  .mono {
    font-family: var(--mono);
    font-size: 12px;
    line-height: 16px;
  }
  .link,
  .link-btn {
    color: var(--accent);
    text-decoration: none;
  }
  .link:hover,
  .link-btn:hover {
    text-decoration: underline;
  }
  .link-btn {
    all: unset;
    color: var(--accent);
    cursor: pointer;
  }

  /* ------------------------------------------------ popovers (the only shadowed level) */
  .pop-anchor {
    position: relative;
  }
  .popover {
    position: absolute;
    right: 0;
    top: calc(100% + 8px);
    z-index: 20;
    width: 240px;
    box-sizing: border-box;
    padding: 8px;
    background: var(--panel);
    border-radius: var(--r-node);
    box-shadow: var(--shadow-pop);
  }
  .pop-group + .pop-group {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--line);
  }
  .pop-title {
    padding: 4px 8px;
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
  }
  .pop-row {
    display: flex;
    align-items: center;
    gap: 8px;
    height: var(--ctrl-h);
    padding: 0 8px;
    border-radius: var(--r-ctrl);
    cursor: pointer;
  }
  .pop-row:hover {
    background: var(--hover);
  }
  .pop-row input {
    margin: 0;
    accent-color: var(--accent);
  }
  .keys {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 8px 12px;
    margin: 4px 8px 8px;
  }
  .keys dt {
    display: flex;
    gap: 4px;
  }
  .keys dd {
    margin: 0;
    color: var(--text2);
  }
  kbd {
    min-width: 20px;
    box-sizing: border-box;
    padding: 0 4px;
    border: 1px solid var(--line);
    border-radius: var(--r-ctrl);
    font-family: var(--font);
    font-size: 11px;
    line-height: 18px;
    text-align: center;
    color: var(--text2);
  }
  .pop-note {
    padding: 8px 8px 4px;
    border-top: 1px solid var(--line);
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
  }

  /* ------------------------------------------------ canvas */
  main {
    position: relative;
    display: grid;
    grid-template-columns: 1fr;
    min-height: 0;
  }
  main.with-inspector {
    grid-template-columns: 1fr 320px;
  }
  .canvas {
    position: relative;
    min-width: 0;
    background: var(--canvas);
  }
  .canvas :global(.svelte-flow) {
    --xy-background-color: var(--canvas);
    background: var(--canvas);
  }
  .canvas.stale :global(.svelte-flow__viewport) {
    filter: grayscale(1);
  }
  .canvas :global(.svelte-flow__edge-labels) {
    z-index: 4;
  }
  .canvas-top {
    position: absolute;
    left: 16px;
    top: 12px;
    z-index: 5;
    pointer-events: none;
  }
  .crumbs {
    display: flex;
    align-items: center;
    gap: 4px;
    color: var(--muted);
    pointer-events: auto;
  }
  .crumb {
    all: unset;
    padding: 0 4px;
    border-radius: var(--r-ctrl);
    color: var(--text2);
    cursor: pointer;
  }
  .crumb:hover {
    background: var(--hover);
    color: var(--text);
  }
  .crumb.current {
    color: var(--text);
    font-weight: 500;
    cursor: default;
  }
  .crumb.current:hover {
    background: none;
  }

  .banner {
    position: absolute;
    left: 50%;
    top: 12px;
    z-index: 6;
    transform: translateX(-50%);
    width: min(640px, calc(100% - 32px));
    box-sizing: border-box;
    display: grid;
    grid-template-columns: 16px 1fr;
    gap: 8px;
    padding: 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-left: 3px solid var(--err);
    border-radius: var(--r-node);
  }
  .banner-icon {
    color: var(--err);
    padding-top: 2px;
  }
  .banner-title {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-weight: 600;
  }
  .banner-file {
    font-weight: 400;
    color: var(--muted);
  }
  .banner-msg {
    margin: 4px 0 0;
    max-height: 96px;
    overflow: auto;
    white-space: pre-wrap;
    font-family: var(--mono);
    font-size: 12px;
    line-height: 16px;
    color: var(--text);
  }
  .banner-hint {
    margin-top: 8px;
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
  }

  .viewcard {
    position: absolute;
    left: 16px;
    bottom: 16px;
    z-index: 5;
    width: 272px;
    box-sizing: border-box;
    padding: 12px;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--r-node);
  }
  .vc-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .vc-head .icon-btn {
    margin: -4px -4px 0 0;
  }
  .vc-titles {
    min-width: 0;
  }
  h1 {
    margin: 0;
    font-size: 15px;
    line-height: 20px;
    font-weight: 600;
  }
  .vc-counts {
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }

  /* ------------------------------------------------ inspector */
  .inspector {
    min-height: 0;
    overflow: auto;
    box-sizing: border-box;
    padding: 16px;
    background: var(--panel);
    border-left: 1px solid var(--line);
  }
  .insp-head {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 8px;
  }
  .insp-titles {
    min-width: 0;
  }
  .insp-actions {
    display: flex;
    margin: -4px -4px 0 0;
  }
  .kicker {
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
  }
  h2 {
    margin: 0;
    font-size: 15px;
    line-height: 20px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .desc,
  .summary {
    margin: 8px 0 0;
    color: var(--text2);
  }
  .fields {
    display: grid;
    grid-template-columns: 88px 1fr;
    gap: 4px 12px;
    margin: 16px 0 0;
  }
  .fields dt {
    color: var(--muted);
  }
  .fields dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  h3 {
    margin: 24px 0 8px;
    display: flex;
    gap: 8px;
    align-items: baseline;
    font-size: 12px;
    line-height: 16px;
    font-weight: 600;
  }
  .n {
    font-weight: 400;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .rows {
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row-btn {
    all: unset;
    box-sizing: border-box;
    width: 100%;
    display: flex;
    flex-direction: column;
    padding: 4px 8px;
    margin: 0 -8px;
    width: calc(100% + 16px);
    border-radius: var(--r-ctrl);
    cursor: pointer;
  }
  .row-btn:hover {
    background: var(--hover);
  }
  .row-head {
    display: flex;
    gap: 8px;
    align-items: baseline;
    min-width: 0;
  }
  .row-name {
    font-weight: 500;
  }
  .row-type {
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
    white-space: nowrap;
  }
  .row-sub {
    display: block;
    font-size: 12px;
    line-height: 16px;
    color: var(--text2);
  }
  .rel {
    display: flex;
    flex-direction: column;
    padding: 4px 0;
  }
  .rel-sub {
    display: flex;
    flex-wrap: wrap;
    gap: 0 8px;
  }
  .issue,
  .change {
    display: grid;
    grid-template-columns: 16px 1fr;
    gap: 8px;
    padding: 6px 0;
  }
  .issue-icon {
    color: var(--err);
    padding-top: 2px;
  }
  .issue .row-sub {
    color: var(--muted);
  }
  .change-icon {
    padding-top: 2px;
  }
  .change-icon.tone-add {
    color: var(--add);
  }
  .change-icon.tone-mod {
    color: var(--mod);
  }
  .change-icon.tone-removed {
    color: var(--text2);
  }
  .cycle {
    margin: 0;
    padding-left: 20px;
    color: var(--muted);
  }
  .metrics {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 4px 12px;
    margin: 0;
  }
  .metrics dt {
    color: var(--text2);
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .metrics dd {
    margin: 0;
    font-variant-numeric: tabular-nums;
  }

  .defs {
    position: absolute;
    width: 0;
    height: 0;
  }
  .arrow-faint {
    fill: var(--strong);
  }
  .arrow-normal {
    fill: var(--dim);
  }
  .arrow-strong {
    fill: var(--text2);
  }
  .arrow-accent {
    fill: var(--accent);
  }
  .arrow-err {
    fill: var(--err);
  }
  .arrow-add {
    fill: var(--add);
  }
  .arrow-mod {
    fill: var(--mod);
  }

  /* ------------------------------------------------ narrow window: inspector becomes a bottom sheet */
  @media (max-width: 899px) {
    .topbar {
      grid-template-columns: minmax(0, 1fr) auto auto;
      gap: 8px;
      padding: 0 8px 0 12px;
    }
    .status {
      display: none;
    }
    main.with-inspector {
      grid-template-columns: 1fr;
      grid-template-rows: 1fr 45%;
    }
    .inspector {
      border-left: none;
      border-top: 1px solid var(--line);
    }
    .viewcard {
      width: auto;
      max-width: calc(100% - 140px);
    }
    main.with-inspector .viewcard :global(.legend) {
      display: none;
    }
  }
</style>
