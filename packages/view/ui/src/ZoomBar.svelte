<script lang="ts">
  import { useSvelteFlow, useViewport, type FitViewOptions } from "@xyflow/svelte";

  import Icon from "./Icon.svelte";

  /** Changing `fitKey` refits the canvas (mode / level / expansion
   *  changes); live reloads keep the user's zoom. */
  let { fitKey, padding }: { fitKey: string; padding: FitViewOptions["padding"] } =
    $props();

  const flow = useSvelteFlow();
  const viewport = useViewport();

  const fit = (duration = 300): void => {
    void flow.fitView({ padding, duration, maxZoom: 1 });
  };

  $effect(() => {
    void fitKey;
    const timer = setTimeout(() => fit(0), 60);
    return () => clearTimeout(timer);
  });

  const isEditable = (target: EventTarget | null): boolean => {
    const el = target as HTMLElement | null;
    return Boolean(
      el && (el.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName)),
    );
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    if (isEditable(event.target)) return;
    if (event.key === "f" || event.key === "F") fit();
    else if (event.key === "+" || event.key === "=") void flow.zoomIn({ duration: 150 });
    else if (event.key === "-") void flow.zoomOut({ duration: 150 });
    else return;
    event.preventDefault();
  };
</script>

<svelte:window onkeydown={onKeydown} />

<div class="zoombar" role="group" aria-label="Zoom">
  <button type="button" title="Zoom out (−)" aria-label="Zoom out" onclick={() => flow.zoomOut({ duration: 150 })}>
    <Icon name="minus" />
  </button>
  <span class="pct">{Math.round(viewport.current.zoom * 100)}%</span>
  <button type="button" title="Zoom in (+)" aria-label="Zoom in" onclick={() => flow.zoomIn({ duration: 150 })}>
    <Icon name="plus" />
  </button>
  <button type="button" title="Fit view (F)" aria-label="Fit view" onclick={() => fit()}>
    <Icon name="fit" />
  </button>
</div>

<style>
  .zoombar {
    position: absolute;
    right: 16px;
    bottom: 16px;
    z-index: 5;
    display: flex;
    align-items: center;
    background: var(--panel);
    border: 1px solid var(--line);
    border-radius: 6px;
    color: var(--text2);
  }
  button {
    all: unset;
    width: var(--ctrl-h);
    height: var(--ctrl-h);
    display: inline-grid;
    place-items: center;
    border-radius: var(--r-ctrl);
    cursor: pointer;
  }
  button:hover {
    background: var(--hover);
    color: var(--text);
  }
  button:focus-visible {
    outline: 2px solid var(--accent);
  }
  .pct {
    width: 40px;
    text-align: center;
    font-size: 12px;
    line-height: 16px;
    font-variant-numeric: tabular-nums;
  }
</style>
