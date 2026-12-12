<script lang="ts">
  import { ICONS, type IconName } from "./icons.ts";

  let { name, size = 16 }: { name: IconName; size?: number } = $props();
</script>

<svg
  aria-hidden="true"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width={(1.25 * 24) / size}
  stroke-linecap="round"
  stroke-linejoin="round"
>
  <!-- static geometry from the ICONS table above, never user input -->
  {@html ICONS[name]}
</svg>

<style>
  svg {
    flex: none;
    display: block;
  }
</style>
