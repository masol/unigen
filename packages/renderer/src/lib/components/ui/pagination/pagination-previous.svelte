<script lang="ts">
  import { buttonVariants } from "$lib/components/ui/button/index.js";
  import { cn } from "$lib/utils/index.js";
  import ChevronLeftIcon from "@lucide/svelte/icons/chevron-left";
  import { Pagination as PaginationPrimitive } from "bits-ui";

  let {
    ref = $bindable(null),
    class: className,
    ...restProps
  }: PaginationPrimitive.PrevButtonProps = $props();
</script>

<PaginationPrimitive.PrevButton
  bind:ref
  aria-label="转到上一页"
  class={cn(
    buttonVariants({ variant: "ghost", size: "default" }),
    "pl-2!",
    className,
  )}
  {...restProps}
>
  <ChevronLeftIcon data-icon="inline-start" />
  <span class="cn-pagination-previous-text hidden sm:block">上一页</span>
</PaginationPrimitive.PrevButton>
