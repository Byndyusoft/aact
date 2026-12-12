<script lang="ts">
  import { getContext } from "svelte";

  import { Handle, Position, type NodeProps } from "@xyflow/svelte";

  import { VIEW_ACTIONS, type ViewActions } from "./actions.ts";
  import Icon from "./Icon.svelte";
  import type { NodeDecoration } from "./decorate.ts";
  import type { Identity, Shape } from "./layout.ts";

  interface C4NodeData extends NodeDecoration {
    name: string;
    label: string;
    description: string;
    typeLine: string;
    identity: Identity;
    shape: Shape;
  }

  let { data }: NodeProps<{ data: C4NodeData }> = $props();

  const actions = getContext<ViewActions>(VIEW_ACTIONS);

  let w = $state(224);
  let h = $state(112);

  const SW = 2;
  const SW_RING = 1.5;
  const RING_OFFSET = 4;

  const ring = $derived(data.ring ?? (data.selected ? "accent" : null));
  const sw = $derived(ring ? SW_RING : SW);

  /** C4 Person: head circle drawn over a "shoulders" body. */
  const person = $derived.by(() => {
    const hd = Math.min(48, Math.round(h * 0.36));
    const bodyTop = hd - Math.round((hd * 14) / 48);
    const rt = Math.round(Math.min(0.4 * (h - bodyTop), w / 2 - hd / 2 - 8));
    return { hd, bodyTop, rt, rb: 12 };
  });

  const shoulders = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rt: number,
    rb: number,
  ): string =>
    `M${x0 + rt} ${y0} H${x1 - rt} A${rt} ${rt} 0 0 1 ${x1} ${y0 + rt} ` +
    `V${y1 - rb} A${rb} ${rb} 0 0 1 ${x1 - rb} ${y1} H${x0 + rb} ` +
    `A${rb} ${rb} 0 0 1 ${x0} ${y1 - rb} V${y0 + rt} A${rt} ${rt} 0 0 1 ${x0 + rt} ${y0} Z`;

  const personRing = $derived.by(() => {
    const { hd, bodyTop, rt, rb } = person;
    const o = RING_OFFSET;
    const yt = bodyTop - o;
    const r = hd / 2 + o;
    const cy = hd / 2;
    const dx = Math.sqrt(Math.max(r * r - (yt - cy) ** 2, 0));
    const x0 = -o;
    const x1 = w + o;
    const y1 = h + o;
    const rT = rt + o;
    const rB = rb + o;
    return (
      `M${w / 2 - dx} ${yt} A${r} ${r} 0 1 1 ${w / 2 + dx} ${yt} H${x1 - rT} ` +
      `A${rT} ${rT} 0 0 1 ${x1} ${yt + rT} V${y1 - rB} A${rB} ${rB} 0 0 1 ${x1 - rB} ${y1} ` +
      `H${x0 + rB} A${rB} ${rB} 0 0 1 ${x0} ${y1 - rB} V${yt + rT} A${rT} ${rT} 0 0 1 ${x0 + rT} ${yt} Z`
    );
  });

  const RY = 12;
  const cylinder = (o: number, s: number): string =>
    `M${-o + s} ${RY} A${w / 2 + o - s} ${RY + o - s} 0 0 1 ${w + o - s} ${RY} ` +
    `V${h - RY} A${w / 2 + o - s} ${RY + o - s} 0 0 1 ${-o + s} ${h - RY} Z`;
  const pipe = (o: number, s: number): string =>
    `M${RY} ${-o + s} H${w - RY} A${RY + o - s} ${h / 2 + o - s} 0 0 1 ${w - RY} ${h + o - s} ` +
    `H${RY} A${RY + o - s} ${h / 2 + o - s} 0 0 1 ${RY} ${-o + s} Z`;

  const padTop = $derived(
    data.shape === "db" ? 28 : data.shape === "person" ? person.hd + 2 : 8,
  );
  const padX = $derived(data.shape === "queue" ? 28 : 12);
  const badgeTop = $derived(data.shape === "person" ? person.bodyTop : 0);

  const select = (): void => actions?.selectElement(data.name);
</script>

<div
  class="node c4-{data.identity} {ring ? `ring-${ring}` : ''}"
  class:c4-dim={data.dim}
  class:framed={data.shape === "box"}
  class:ringed={Boolean(ring)}
  class:ring-dashed={data.ringDashed}
  style:--sw="{sw}px"
  bind:clientWidth={w}
  bind:clientHeight={h}
  role="button"
  tabindex="0"
  aria-label="{data.typeLine}: {data.label}"
  aria-pressed={data.selected}
  onclick={select}
  onkeydown={(event) => {
    if (event.key === "Enter") select();
  }}
>
  <Handle type="target" position={Position.Left} />
  {#if data.shape !== "box"}
    <svg class="shape" width={w} height={h} viewBox="0 0 {w} {h}" aria-hidden="true">
      {#if data.shape === "person"}
        {#if ring}<path class="ring" d={personRing} />{/if}
        <path
          class="body"
          d={shoulders(sw / 2, person.bodyTop + sw / 2, w - sw / 2, h - sw / 2, Math.max(person.rt - sw / 2, 0), person.rb - sw / 2)}
        />
        <circle class="body" cx={w / 2} cy={person.hd / 2} r={person.hd / 2 - sw / 2} />
      {:else if data.shape === "db"}
        {#if ring}<path class="ring" d={cylinder(RING_OFFSET, 0)} />{/if}
        <path class="body" d={cylinder(0, sw / 2)} />
        <path
          class="rim"
          d="M{sw / 2} {RY} A{w / 2 - sw / 2} {RY - sw / 2} 0 0 0 {w - sw / 2} {RY}"
        />
      {:else}
        {#if ring}<path class="ring" d={pipe(RING_OFFSET, 0)} />{/if}
        <path class="body" d={pipe(0, sw / 2)} />
        <path
          class="rim"
          d="M{w - RY} {sw / 2} A{RY - sw / 2} {h / 2 - sw / 2} 0 0 0 {w - RY} {h - sw / 2}"
        />
      {/if}
    </svg>
  {/if}
  <div class="text" style:inset="{padTop}px {padX}px 8px">
    <span class="name">{data.label}</span>
    <span class="type">[{data.typeLine}]</span>
    {#if data.description}
      <span class="desc">{data.description}</span>
    {/if}
  </div>
  {#if data.badge}
    <span class="badge tone-{data.badge.tone}" style:top="{badgeTop - 10}px" title={data.badge.title}>
      {#if data.badge.icon}<Icon name={data.badge.icon} size={12} />{/if}
      {#if data.badge.text}<span>{data.badge.text}</span>{/if}
    </span>
  {/if}
  <Handle type="source" position={Position.Right} />
</div>

<style>
  .node {
    position: relative;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
    color: var(--ink);
    cursor: pointer;
  }
  .node:focus-visible {
    outline: 2px solid var(--accent);
    outline-offset: 6px;
  }
  .framed {
    background: var(--fill);
    border: var(--sw) solid var(--stroke);
    border-radius: var(--r-node);
  }
  .framed.ringed {
    outline: 2px solid var(--ring);
    outline-offset: 3px;
  }
  .framed.ringed.ring-dashed {
    outline-style: dashed;
  }
  .framed:hover {
    background: color-mix(in srgb, var(--stroke) 4%, var(--fill));
  }
  .shape {
    position: absolute;
    inset: 0;
    overflow: visible;
  }
  .body {
    fill: var(--fill);
    stroke: var(--stroke);
    stroke-width: var(--sw);
  }
  .node:hover .body {
    fill: color-mix(in srgb, var(--stroke) 4%, var(--fill));
  }
  .rim {
    fill: none;
    stroke: var(--stroke);
    stroke-width: var(--sw);
  }
  .ring {
    fill: none;
    stroke: var(--ring);
    stroke-width: 2;
  }
  .ring-dashed .ring {
    stroke-dasharray: 4 3;
  }
  .text {
    position: absolute;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    min-width: 0;
  }
  .name {
    font-size: 15px;
    line-height: 20px;
    font-weight: 600;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .type {
    font-size: 11px;
    line-height: 16px;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .desc {
    margin-top: 4px;
    font-size: 12px;
    line-height: 16px;
    color: var(--text2);
    overflow: hidden;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .c4-dim .desc {
    color: var(--muted);
  }
  .badge {
    position: absolute;
    right: -10px;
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
    line-height: 20px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    box-shadow: 0 0 0 2px var(--canvas);
  }
  .tone-err {
    background: var(--err);
  }
  .tone-add {
    background: var(--add);
  }
  .tone-mod {
    background: var(--mod);
  }
  .node :global(.svelte-flow__handle) {
    opacity: 0;
    pointer-events: none;
  }
</style>
