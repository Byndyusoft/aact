<script lang="ts">
  import Icon from "./Icon.svelte";
  import { searchModel, type SearchHit } from "./search.ts";
  import type { Model } from "./types.ts";

  let {
    model,
    onpick,
    onclose,
  }: {
    model: Model;
    /** `isolate`: also focus on the hit's neighbours (⇧↵). */
    onpick: (hit: SearchHit, isolate: boolean) => void;
    onclose: () => void;
  } = $props();

  let query = $state("");
  let active = $state(0);
  let input = $state<HTMLInputElement | null>(null);

  const hits = $derived(searchModel(model, query));
  /** Hits split into their groups, each row keeping its flat index. */
  const groups = $derived.by(() => {
    const out: { name: string; rows: { hit: SearchHit; i: number }[] }[] = [];
    hits.forEach((hit, i) => {
      const last = out[out.length - 1];
      if (last?.name === hit.group) last.rows.push({ hit, i });
      else out.push({ name: hit.group, rows: [{ hit, i }] });
    });
    return out;
  });
  const keyOf = (hit: SearchHit): string =>
    hit.kind === "relation" ? `r:${hit.from}->${hit.to}:${hit.label}` : `${hit.kind}:${hit.name}`;

  $effect(() => {
    input?.focus();
  });
  $effect(() => {
    void query;
    active = 0;
  });

  const pick = (hit: SearchHit | undefined, isolate = false): void => {
    if (hit) onpick(hit, isolate);
  };

  const onkeydown = (event: KeyboardEvent): void => {
    if (event.key === "ArrowDown") active = Math.min(active + 1, hits.length - 1);
    else if (event.key === "ArrowUp") active = Math.max(active - 1, 0);
    else if (event.key === "Enter") pick(hits[active], event.shiftKey);
    else if (event.key === "Escape") onclose();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
</script>

<div class="scrim" role="presentation" onclick={onclose}></div>
<div class="search" role="dialog" aria-label="Find element">
  <div class="field">
    <Icon name="search" />
    <input
      bind:this={input}
      bind:value={query}
      {onkeydown}
      placeholder="Find element, boundary or relationship"
      aria-label="Find element, boundary or relationship"
      aria-controls="search-results"
      aria-activedescendant={hits.length ? `hit-${active}` : undefined}
      autocomplete="off"
      spellcheck="false"
    />
  </div>
  {#if query.trim()}
    <div class="results" id="search-results" role="listbox" aria-label="Results">
      {#if hits.length}<div class="total">{hits.length} {hits.length === 1 ? "result" : "results"}</div>{/if}
      {#each groups as group (group.name)}
        <div class="group" role="group" aria-label={group.name}>
          <div class="group-head"><span>{group.name}</span><span class="n">{group.rows.length}</span></div>
          {#each group.rows as { hit, i } (keyOf(hit))}
            <button id="hit-{i}" type="button" role="option" aria-selected={i === active} class:active={i === active} onclick={(e) => pick(hit, e.shiftKey)} onpointermove={() => (active = i)}>
              <span class="label">
                {#if hit.match}{hit.label.slice(0, hit.match[0])}<mark>{hit.label.slice(hit.match[0], hit.match[1])}</mark>{hit.label.slice(hit.match[1])}{:else}{hit.label}{/if}
              </span>
              {#if hit.typeLine}<span class="type">[{hit.typeLine}]</span>{/if}
              {#if hit.within}<span class="within">{hit.kind === "relation" ? hit.within : `in ${hit.within}`}</span>{/if}
              {#if i === active}<span class="enter" aria-hidden="true">Open <kbd>↵</kbd></span>{/if}
            </button>
          {/each}
        </div>
      {:else}
        <div class="empty">No matches</div>
      {/each}
    </div>
    <div class="hints" aria-hidden="true">
      <span><kbd>↑</kbd><kbd>↓</kbd> Move</span>
      <span><kbd>↵</kbd> Open</span>
      <span><kbd>⇧↵</kbd> Isolate</span>
      <span><kbd>Esc</kbd> Close</span>
    </div>
  {/if}
</div>

<style>
  .scrim {
    position: fixed;
    inset: 0;
    z-index: 20;
  }
  .search {
    position: fixed;
    top: 64px;
    left: 50%;
    transform: translateX(-50%);
    width: min(480px, calc(100vw - 32px));
    z-index: 21;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: var(--r-node);
    box-shadow: var(--shadow-pop);
    overflow: hidden;
  }
  .field {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 12px;
    height: 40px;
    color: var(--muted);
  }
  input {
    flex: 1;
    min-width: 0;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
  }
  .results {
    padding: 4px;
    border-top: 1px solid var(--line);
    max-height: min(400px, calc(100vh - 200px));
    overflow: auto;
  }
  .total,
  .group-head {
    display: flex;
    justify-content: space-between;
    padding: 6px 8px 4px;
    font-size: 12px;
    line-height: 16px;
    color: var(--muted);
    font-variant-numeric: tabular-nums;
  }
  .group + .group {
    margin-top: 4px;
  }
  mark {
    background: color-mix(in srgb, var(--accent) 14%, transparent);
    color: inherit;
    border-radius: 2px;
  }
  .within {
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .enter {
    margin-left: auto;
    flex: none;
    font-size: 11px;
    color: var(--muted);
  }
  kbd {
    display: inline-block;
    min-width: 16px;
    padding: 0 4px;
    border: 1px solid var(--line);
    border-radius: 3px;
    font: 11px/16px var(--font);
    text-align: center;
    color: var(--text2);
  }
  .hints {
    display: flex;
    gap: 16px;
    padding: 8px 12px;
    border-top: 1px solid var(--line);
    font-size: 11px;
    color: var(--muted);
  }
  .hints span {
    display: inline-flex;
    gap: 4px;
    align-items: center;
  }
  button {
    display: flex;
    align-items: baseline;
    gap: 8px;
    width: 100%;
    padding: 6px 8px;
    border: 0;
    border-radius: var(--r-ctrl);
    background: transparent;
    color: var(--text);
    font: inherit;
    font-size: 13px;
    text-align: left;
    cursor: pointer;
  }
  button.active {
    background: var(--hover);
  }
  .label {
    font-weight: 500;
    white-space: nowrap;
  }
  .type {
    font-size: 11px;
    color: var(--text2);
    white-space: nowrap;
  }
  .empty {
    padding: 8px;
    font-size: 13px;
    color: var(--muted);
  }
</style>
