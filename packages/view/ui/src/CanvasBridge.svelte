<script lang="ts">
  import { useSvelteFlow, type FitViewOptions } from "@xyflow/svelte";

  /**
   * Renders nothing; lives inside SvelteFlow so the app can steer the
   * viewport. Each new `target` (a fresh `seq`) zooms to that node —
   * after ZoomBar's own refit, which runs 60ms after a layout change.
   */
  let {
    target,
    padding,
  }: {
    target: { readonly id: string; readonly seq: number } | null;
    padding: FitViewOptions["padding"];
  } = $props();

  const flow = useSvelteFlow();

  $effect(() => {
    if (!target) return;
    const id = target.id;
    const timer = setTimeout(() => {
      void flow.fitView({ nodes: [{ id }], padding, maxZoom: 1, duration: 300 });
    }, 120);
    return () => clearTimeout(timer);
  });
</script>
