<script lang="ts">
  import { Input } from "$lib/components/ui/input";
  import * as Tabs from "$lib/components/ui/tabs";
  import { IconSearch, IconX } from "@tabler/icons-svelte";
  import { ALL_CATEGORY } from "./category";

  let {
    searchQuery = $bindable(""),
    activeCategory = $bindable(ALL_CATEGORY),
    categories,
    disabled = false,
  }: {
    searchQuery?: string;
    activeCategory?: string;
    categories: string[];
    disabled?: boolean;
  } = $props();
</script>

<div class="space-y-4">
  <div class="relative max-w-md">
    <IconSearch
      size={16}
      stroke={1.5}
      class="absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground pointer-events-none"
    />
    <Input
      bind:value={searchQuery}
      placeholder="搜索命令名称、描述或 ID..."
      class="pl-9 rounded-xl"
      aria-label="搜索命令"
      {disabled}
    />
    {#if searchQuery}
      <button
        type="button"
        class="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground
                       hover:text-foreground transition-all duration-200"
        aria-label="清除搜索"
        title="清除搜索"
        onclick={() => {
          searchQuery = "";
        }}
      >
        <IconX size={16} stroke={1.5} />
      </button>
    {/if}
  </div>

  <Tabs.Root bind:value={activeCategory}>
    <Tabs.List class="w-full justify-start flex-wrap h-auto gap-1">
      {#each categories as cat (cat)}
        <Tabs.Trigger value={cat} class="rounded-xl">
          {cat}
        </Tabs.Trigger>
      {/each}
    </Tabs.List>
  </Tabs.Root>
</div>
