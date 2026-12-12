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
    onpick: (hit: SearchHit) => void;
    onclose: () => void;
  } = $props();

  let query = $state("");
  let active = $state(0);
  let input = $state<HTMLInputElement | null>(null);

  const hits = $derived(searchModel(model, query));

  $effect(() => {
    input?.focus();
  });
  $effect(() => {
    void query;
    active = 0;
  });

  const pick = (hit: SearchHit | undefined): void => {
    if (hit) onpick(hit);
  };

  const onkeydown = (event: KeyboardEvent): void => {
    if (event.key === "ArrowDown") active = Math.min(active + 1, hits.length - 1);
    else if (event.key === "ArrowUp") active = Math.max(active - 1, 0);
    else if (event.key === "Enter") pick(hits[active]);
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
      placeholder="Find element or boundary"
      aria-label="Find element or boundary"
      aria-controls="search-results"
      aria-activedescendant={hits.length ? `hit-${active}` : undefined}
      autocomplete="off"
      spellcheck="false"
    />
  </div>
  {#if query.trim()}
    <ul id="search-results" role="listbox">
      {#each hits as hit, i (hit.kind + hit.name)}
        <li id="hit-{i}" role="option" aria-selected={i === active}>
          <button type="button" class:active={i === active} onclick={() => pick(hit)} onpointermove={() => (active = i)}>
            <span class="label">{hit.label}</span>
            <span class="type">[{hit.typeLine}]</span>
            {#if hit.path}<span class="path">{hit.path}</span>{/if}
          </button>
        </li>
      {:else}
        <li class="empty">No matches</li>
      {/each}
    </ul>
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
  ul {
    list-style: none;
    margin: 0;
    padding: 4px;
    border-top: 1px solid var(--line);
    max-height: 320px;
    overflow: auto;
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
  .path {
    margin-left: auto;
    font-size: 11px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .empty {
    padding: 8px;
    font-size: 13px;
    color: var(--muted);
  }
</style>
