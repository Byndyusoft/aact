<script lang="ts">
  import type { LegendRow } from "./decorate.ts";

  let { rows }: { rows: readonly LegendRow[] } = $props();

  const IDENTITY: Readonly<Record<string, string>> = {
    person: "c4-person",
    system: "c4-system",
    container: "c4-container",
    component: "c4-component",
    db: "c4-container",
    queue: "c4-container",
    external: "c4-external",
  };
</script>

<ul class="legend">
  {#each rows as row (row.key)}
    <li>
      <svg class="sw {IDENTITY[row.key] ?? ''}" width="24" height="16" viewBox="0 0 24 16" aria-hidden="true">
        {#if row.key === "person"}
          <path class="shape" d="M6.5 7.5H17.5A3.5 3.5 0 0 1 21 11V12.75A2 2 0 0 1 19 14.75H5A2 2 0 0 1 3 12.75V11A3.5 3.5 0 0 1 6.5 7.5Z" />
          <circle class="shape" cx="12" cy="4.25" r="3.25" />
        {:else if row.key === "db"}
          <path class="shape" d="M3 4A9 2.5 0 0 1 21 4V12A9 2.5 0 0 1 3 12Z" />
          <path class="rim" d="M3 4A9 2.5 0 0 0 21 4" />
        {:else if row.key === "queue"}
          <path class="shape" d="M5 3H19A2.5 5 0 0 1 19 13H5A2.5 5 0 0 1 5 3Z" />
          <path class="rim" d="M19 3A2.5 5 0 0 0 19 13" />
        {:else if row.key === "boundary"}
          <rect class="boundary" x="1" y="2" width="22" height="12" rx="3" />
        {:else if row.key === "rel" || row.key.startsWith("rel-")}
          <g class="edge tone-{row.key === 'rel' ? 'normal' : row.key.slice(4)}">
            <path class="line" d="M1 8H16" />
            <path class="head" d="M15 4.5 22 8 15 11.5Z" />
          </g>
        {:else if row.key.startsWith("ring-")}
          <rect class="inner" x="5" y="4" width="14" height="8" rx="2" />
          <rect class="ring tone-{row.key.slice(5)}" x="2" y="1" width="20" height="14" rx="4" />
        {:else if row.key === "selected"}
          <rect class="selected-ring" x="1" y="1" width="22" height="14" rx="4" />
          <rect class="shape c4-container" x="4" y="4" width="16" height="8" rx="2" />
        {:else if row.key === "focus-near"}
          <rect class="shape c4-container c4-near" x="2" y="2" width="20" height="12" rx="3" />
        {:else if row.key === "focus-far"}
          <rect class="shape c4-dim" x="2" y="2" width="20" height="12" rx="3" />
        {:else if row.key === "removed"}
          <rect class="inner removed" x="2" y="2" width="20" height="12" rx="3" />
        {:else}
          <rect class="shape" x="2" y="2" width="20" height="12" rx="3" />
        {/if}
      </svg>
      <span>{row.label}</span>
    </li>
  {/each}
</ul>

<style>
  .legend {
    list-style: none;
    margin: 12px 0 0;
    padding: 12px 0 0;
    border-top: 1px solid var(--line);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  li {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    line-height: 16px;
    color: var(--text2);
  }
  .sw {
    flex: none;
  }
  .shape {
    fill: var(--fill);
    stroke: var(--stroke);
    stroke-width: 1.5;
  }
  .rim {
    fill: none;
    stroke: var(--stroke);
    stroke-width: 1.5;
  }
  .boundary {
    fill: none;
    stroke: var(--boundary-stroke);
    stroke-width: 1.5;
    stroke-dasharray: 4 2;
  }
  .edge {
    --c: var(--dim);
  }
  .edge.tone-add {
    --c: var(--add);
  }
  .edge.tone-mod {
    --c: var(--mod);
  }
  .edge.tone-err {
    --c: var(--err);
  }
  .edge.tone-removed {
    opacity: 0.45;
  }
  .removed {
    opacity: 0.45;
  }
  .line {
    fill: none;
    stroke: var(--c);
    stroke-width: 1.5;
    stroke-dasharray: 5 4;
  }
  .head {
    fill: var(--c);
  }
  .inner {
    fill: var(--panel);
    stroke: var(--dim);
    stroke-width: 1.5;
  }
  .selected-ring {
    fill: none;
    stroke: var(--accent);
    stroke-width: 1.5;
  }
  .ring {
    fill: none;
    stroke-width: 1.5;
  }
  .ring.tone-add {
    stroke: var(--add);
  }
  .ring.tone-mod {
    stroke: var(--mod);
  }
  .ring.tone-err {
    stroke: var(--err);
  }
  .ring.tone-warn {
    stroke: var(--warn);
    stroke-dasharray: 3 2;
  }
</style>
