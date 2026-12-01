<script lang="ts">
  import {
    cn,
    type WithElementRef,
    type WithoutChildren,
  } from "$lib/utils/index.js";
  import MoreHorizontalIcon from "@lucide/svelte/icons/more-horizontal";
  import type { HTMLAttributes } from "svelte/elements";

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: WithoutChildren<
    WithElementRef<HTMLAttributes<HTMLSpanElement>>
  > = $props();
</script>

<span
  bind:this={ref}
  aria-hidden="true"
  data-slot="pagination-ellipsis"
  class={cn(
    "size-9 items-center justify-center [&_svg:not([class*='size-'])]:size-4 flex",
    className,
  )}
  {...restProps}
>
  <MoreHorizontalIcon />
  <span class="sr-only">更多</span>
</span>
