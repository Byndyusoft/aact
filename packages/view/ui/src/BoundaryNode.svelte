<script lang="ts">
  import { getContext } from "svelte";

  import { Handle, Position, type NodeProps } from "@xyflow/svelte";

  import { VIEW_ACTIONS, type ViewActions } from "./actions.ts";
  import Icon from "./Icon.svelte";
  import type { NodeDecoration } from "./decorate.ts";
  import type { BoundaryKind } from "./types.ts";

  interface BoundaryNodeData extends NodeDecoration {
    name: string;
    label: string;
    kind: BoundaryKind;
    description: string;
    childLabel: string;
    typeLine: string;
    expanded: boolean;
    canExpand: boolean;
  }

  let { data }: NodeProps<{ data: BoundaryNodeData }> = $props();

  const actions = getContext<ViewActions>(VIEW_ACTIONS);

  /** A collapsed boundary reads as the C4 element it stands for. */
  const identity = $derived(
    data.kind === "Container"
      ? "container"
      : data.kind === "Component"
        ? "component"
        : "system",
  );
  const ring = $derived(data.ring ?? (data.selected ? "accent" : null));

  const open = (): void => {
    if (data.canExpand) actions?.toggleBoundary(data.name, data.label);
    else actions?.enterBoundary(data.name, data.label);
  };
  const select = (): void => actions?.selectBoundary(data.name);

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Enter") select();
    if (event.key === " ") {
      event.preventDefault();
      open();
    }
  };
  const openTitle = $derived(
    data.canExpand ? "Expand (double-click)" : "Open (double-click)",
  );
</script>

{#if data.expanded}
  <div class="boundary" class:c4-removed={data.removed} class:selected={data.selected} class:ring-mod={data.ring === "mod"} class:ring-add={data.ring === "add"} class:ring-err={data.ring === "err"} class:ring-warn={data.ring === "warn"}>
    <Handle type="target" position={Position.Left} />
    <div
      class="label"
      role="button"
      tabindex="0"
      aria-label="{data.typeLine} boundary: {data.label}"
      aria-pressed={data.selected}
      onclick={select}
      ondblclick={(event) => {
        event.stopPropagation();
        open();
      }}
      onkeydown={onKeydown}
    >
      <span class="name">{data.label}</span>
      <span class="type">[{data.typeLine}]</span>
      {#if data.canExpand}
        <button
          type="button"
          class="icon-btn"
          title="Collapse"
          aria-label="Collapse {data.label}"
          onclick={(event) => {
            event.stopPropagation();
            open();
          }}
        ><Icon name="shrink" size={12} /></button>
      {/if}
    </div>
    <Handle type="source" position={Position.Right} />
  </div>
{:else}
  <div
    class="collapsed c4-{identity} {ring ? `ring-${ring}` : ''}"
    class:c4-dim={data.dim}
    class:c4-near={data.near}
    class:c4-removed={data.removed}
    class:ringed={Boolean(ring)}
    class:ring-dashed={data.ringDashed}
    role="button"
    tabindex="0"
    aria-label="{data.typeLine}: {data.label}, {data.childLabel}"
    aria-pressed={data.selected}
    title={openTitle}
    onclick={select}
    ondblclick={(event) => {
      event.stopPropagation();
      open();
    }}
    onkeydown={onKeydown}
  >
    <Handle type="target" position={Position.Left} />
    <span class="name">{data.label}</span>
    <span class="type">[{data.typeLine}]</span>
    <span class="children"><Icon name="expand" size={12} />{data.childLabel}</span>
    {#if data.badge}
      <span class="badge tone-{data.badge.tone}" title={data.badge.title}>
        {#if data.badge.icon}<Icon name={data.badge.icon} size={12} />{/if}
        {#if data.badge.text}<span>{data.badge.text}</span>{/if}
      </span>
    {/if}
    <Handle type="source" position={Position.Right} />
  </div>
{/if}

<style>
  .boundary {
    --b: var(--boundary-stroke);
    position: relative;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    border: 1.5px dashed var(--b);
    border-radius: var(--r-bound);
  }
  .boundary.ring-add {
    --b: var(--add);
  }
  .boundary.ring-mod {
    --b: var(--mod);
  }
  .boundary.ring-err {
    --b: var(--err);
  }
  .boundary.ring-warn {
    --b: var(--warn);
  }
  .boundary.selected {
    --b: var(--accent);
  }
  .label {
    position: absolute;
    left: 12px;
    top: 12px;
    max-width: calc(100% - 24px);
    box-sizing: border-box;
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 0 4px;
    border-radius: var(--r-ctrl);
    background: var(--canvas);
    color: var(--b);
    cursor: pointer;
  }
  .label .name {
    font-size: 13px;
    line-height: 20px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .label .type {
    font-size: 11px;
    line-height: 16px;
    white-space: nowrap;
  }
  .icon-btn {
    all: unset;
    align-self: center;
    display: inline-grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: var(--r-ctrl);
    color: var(--text2);
    cursor: pointer;
  }
  .icon-btn:hover {
    background: var(--hover);
    color: var(--text);
  }
  .collapsed {
    position: relative;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    padding: 8px 12px;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    background: var(--fill);
    border: 2px solid var(--stroke);
    border-radius: var(--r-node);
    color: var(--ink);
    cursor: pointer;
  }
  .collapsed:hover {
    background: color-mix(in srgb, var(--stroke) 4%, var(--fill));
  }
  .collapsed.ringed {
    border-width: 1.5px;
    outline: 2px solid var(--ring);
    outline-offset: 3px;
  }
  .collapsed.ringed.ring-dashed {
    outline-style: dashed;
  }
  .label:focus-visible,
  .collapsed:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 6px;
  }
  .collapsed .name {
    font-size: 15px;
    line-height: 20px;
    font-weight: 600;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .collapsed .type {
    font-size: 11px;
    line-height: 16px;
  }
  .children {
    margin-top: 4px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    line-height: 16px;
  }
  .badge {
    position: absolute;
    right: -10px;
    top: -10px;
    min-width: 20px;
    height: 20px;
    box-sizing: border-box;
    padding: 0 4px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 2px;
    border-radius: 10px;
    color: var(--on-status);
    font-size: 11px;
    font-weight: 600;
    box-shadow: 0 0 0 2px var(--canvas);
  }
  .tone-err {
    background: var(--err);
  }
  .tone-warn {
    background: var(--warn);
  }
  .tone-neutral {
    background: var(--muted);
  }
  .tone-add {
    background: var(--add);
  }
  .tone-mod {
    background: var(--mod);
  }
  .boundary :global(.svelte-flow__handle),
  .collapsed :global(.svelte-flow__handle) {
    opacity: 0;
    pointer-events: none;
  }
</style>
