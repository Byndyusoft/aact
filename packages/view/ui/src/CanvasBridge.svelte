<script lang="ts">
  import { useSvelteFlow, useViewport, type FitViewOptions } from "@xyflow/svelte";

  /**
   * Renders nothing; lives inside SvelteFlow so the app can steer the
   * viewport. Each new `target` (a fresh `seq`) zooms to that node —
   * after ZoomBar's own refit, which runs 60ms after a layout change.
   * It also reports the zoom level, for the level of detail.
   */
  let {
    target,
    padding,
    onzoom,
  }: {
    target: { readonly id: string; readonly seq: number } | null;
    padding: FitViewOptions["padding"];
    onzoom?: (zoom: number) => void;
  } = $props();

  const flow = useSvelteFlow();
  const viewport = useViewport();

  $effect(() => {
    onzoom?.(viewport.current.zoom);
  });

  $effect(() => {
    if (!target) return;
    const id = target.id;
    const timer = setTimeout(() => {
      void flow.fitView({ nodes: [{ id }], padding, maxZoom: 1, duration: 300 });
    }, 120);
    return () => clearTimeout(timer);
  });
</script>
