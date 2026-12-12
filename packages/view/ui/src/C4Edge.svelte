<script lang="ts">
  import { getContext } from "svelte";

  import {
    BaseEdge,
    EdgeLabel,
    getBezierPath,
    type EdgeProps,
  } from "@xyflow/svelte";

  import { VIEW_ACTIONS, type ViewActions } from "./actions.ts";
  import type { EdgeTone } from "./decorate.ts";
  import type { EdgeData } from "./layout.ts";
  import { roundedPath } from "./geometry.ts";

  type C4EdgeData = EdgeData & { tone?: EdgeTone; curved?: boolean };

  let {
    id,
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    data,
  }: EdgeProps & { data?: C4EdgeData } = $props();

  const actions = getContext<ViewActions>(VIEW_ACTIONS);

  const tone = $derived<EdgeTone>(data?.tone ?? "normal");

  /** Routed: ELK's orthogonal route with rounded bends. Curved, or no
   *  route yet: a bezier between the handles. */
  const geometry = $derived.by(() => {
    const points = data?.points;
    if (points && points.length >= 2 && !data?.curved) {
      const box = data?.labelBox;
      return {
        path: roundedPath(points, 8),
        labelX: box ? box.x + box.width / 2 : (points[0]!.x + points.at(-1)!.x) / 2,
        labelY: box ? box.y + box.height / 2 : (points[0]!.y + points.at(-1)!.y) / 2,
      };
    }
    const [path, labelX, labelY] = getBezierPath({
      sourceX,
      sourceY,
      targetX,
      targetY,
      sourcePosition,
      targetPosition,
    });
    return { path, labelX, labelY };
  });

  const lines = $derived(tone === "faint" ? [] : (data?.lines ?? []));
  const title = $derived((data?.lines ?? []).join(" "));
</script>

<BaseEdge
  {id}
  path={geometry.path}
  class="c4-edge tone-{tone}"
  markerEnd="url(#aact-arrow-{tone})"
  interactionWidth={16}
/>
{#if lines.length}
  <EdgeLabel x={geometry.labelX} y={geometry.labelY} class="c4-edge-label tone-{tone}">
    <button
      type="button"
      class="chip"
      {title}
      onclick={() => actions?.selectEdge(id)}
    >
      <span class="line1">{lines[0]}</span>
      {#if lines[1]}<span class="line2">{lines[1]}</span>{/if}
    </button>
  </EdgeLabel>
{/if}

<style>
  :global(.svelte-flow__edge-path.c4-edge) {
    fill: none;
    stroke: var(--edge);
    stroke-width: 1.5;
    stroke-dasharray: 5 4;
  }
  :global(.c4-edge.tone-faint),
  :global(.c4-edge-label.tone-faint) {
    --edge: var(--strong);
    --edge-text: var(--muted);
  }
  :global(.c4-edge.tone-faint) {
    stroke-width: 1;
  }
  :global(.c4-edge.tone-normal),
  :global(.c4-edge-label.tone-normal) {
    --edge: var(--dim);
    --edge-text: var(--muted);
  }
  :global(.c4-edge.tone-strong),
  :global(.c4-edge-label.tone-strong) {
    --edge: var(--text2);
    --edge-text: var(--text2);
  }
  :global(.c4-edge.tone-accent),
  :global(.c4-edge-label.tone-accent) {
    --edge: var(--accent);
    --edge-text: var(--accent);
  }
  :global(.c4-edge.tone-err),
  :global(.c4-edge-label.tone-err) {
    --edge: var(--err);
    --edge-text: var(--err);
  }
  :global(.c4-edge.tone-add),
  :global(.c4-edge-label.tone-add) {
    --edge: var(--add);
    --edge-text: var(--add);
  }
  :global(.c4-edge.tone-removed),
  :global(.c4-edge-label.tone-removed) {
    --edge: var(--dim);
    --edge-text: var(--muted);
    opacity: 0.45;
  }
  :global(.c4-edge-label.tone-removed .chip) {
    text-decoration: line-through;
  }
  :global(.c4-edge.tone-mod),
  :global(.c4-edge-label.tone-mod) {
    --edge: var(--mod);
    --edge-text: var(--mod);
  }
  :global(.svelte-flow__edge-label.c4-edge-label) {
    background: transparent;
    padding: 0;
  }
  .chip {
    all: unset;
    box-sizing: border-box;
    max-width: 180px;
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0 4px;
    border-radius: var(--r-ctrl);
    background: var(--canvas);
    color: var(--edge-text);
    text-align: center;
    cursor: pointer;
  }
  .chip:hover {
    color: var(--text);
  }
  .chip:focus-visible {
    outline: 2px solid var(--accent);
  }
  .line1,
  .line2 {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .line1 {
    font-size: 12px;
    line-height: 16px;
  }
  .line2 {
    font-size: 11px;
    line-height: 16px;
  }
</style>
