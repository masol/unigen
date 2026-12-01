<script lang="ts">
	import { buttonVariants } from "$lib/components/ui/button/index.js";
	import { cn } from "$lib/utils/index.js";
	import ChevronRightIcon from '@lucide/svelte/icons/chevron-right';
	import { Pagination as PaginationPrimitive } from "bits-ui";

	let {
		ref = $bindable(null),
		class: className,
		...restProps
	}: PaginationPrimitive.NextButtonProps = $props();
</script>

<PaginationPrimitive.NextButton
	bind:ref
	aria-label="转到下一页"
	class={cn(
		buttonVariants({ variant: "ghost", size: "default" }),
		"pr-2!",
		className
	)}
	{...restProps}
>
	<span class="cn-pagination-next-text hidden sm:block">下一页</span>
	<ChevronRightIcon data-icon="inline-end" />
</PaginationPrimitive.NextButton>
