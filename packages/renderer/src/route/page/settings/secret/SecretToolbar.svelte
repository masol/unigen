<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import { IconKey, IconSearch, IconX } from "@tabler/icons-svelte";

  let {
    totalCount = 0,
    visibleCount = 0,
    query = $bindable(""),
  }: {
    totalCount?: number;
    visibleCount?: number;
    query?: string;
  } = $props();

  const filtering = $derived(query.trim().length > 0);

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && query) {
      event.preventDefault();
      query = "";
    }
  }
</script>

<div class="space-y-3">
  <div class="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    <span class="inline-flex items-center gap-1.5">
      <IconKey size={14} stroke={1.5} />
      共 {totalCount} 组密钥
    </span>

    {#if filtering}
      <span class="text-border">·</span>
      <span aria-live="polite">当前显示 {visibleCount} 组</span>
    {/if}
  </div>

  <div class="relative min-w-0">
    <IconSearch
      size={16}
      stroke={1.5}
      class="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
    />

    <Input
      bind:value={query}
      placeholder="搜索密钥名称、类别或字段…"
      class="rounded-xl pl-9 pr-10"
      aria-label="搜索密钥"
      onkeydown={handleKeydown}
    />

    {#if query}
      <button
        type="button"
        class="absolute right-2.5 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground transition-all duration-200 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        aria-label="清除搜索内容"
        title="清除搜索内容"
        onclick={() => (query = "")}
      >
        <IconX size={14} stroke={1.5} />
      </button>
    {/if}
  </div>
</div>
