<!-- packages/renderer/src/route/page/settings/channels/ChannelsSearchBar.svelte -->
<script lang="ts">
  import { channelsStore } from "$lib/store/channel/channelsStore.svelte";
  import { IconFilterOff } from "@tabler/icons-svelte";
  import SearchBar from "../_shared/SearchBar.svelte";

  const totalCount = $derived(channelsStore.items.length);
  const linkedCount = $derived(channelsStore.linkedCount);
  const filteredCount = $derived(channelsStore.filtered.length);

  const filteredLinkedCount = $derived(
    channelsStore.filtered.filter((item) => item.linked).length,
  );
</script>

<div class="flex flex-col gap-3">
  <div class="flex flex-col gap-3 lg:flex-row lg:items-center">
    <div class="min-w-0 flex-1">
      <SearchBar
        bind:value={channelsStore.searchQuery}
        placeholder="搜索聊天工具（支持拼音）…"
      />
    </div>

    <div
      class="flex shrink-0 flex-wrap items-center gap-2 self-start lg:self-auto"
    >
      <button
        type="button"
        aria-pressed={channelsStore.showOnlyLinked}
        class={[
          "flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all duration-200",
          channelsStore.showOnlyLinked
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
        ]}
        onclick={() => channelsStore.toggleShowOnlyLinked()}
      >
        仅显示已关联
      </button>

      <button
        type="button"
        class={[
          "flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted-foreground transition-colors duration-200 hover:text-foreground",
          !channelsStore.isFiltering && "invisible",
        ]}
        onclick={() => channelsStore.clearAllFilters()}
        aria-label="清除全部筛选"
        title="清除全部筛选"
      >
        <IconFilterOff size={12} stroke={1.5} />
        清除
      </button>
    </div>
  </div>

  <div class="flex min-h-5 items-center">
    <p class="text-xs tabular-nums text-muted-foreground">
      {#if channelsStore.isFiltering}
        {#if filteredCount === 0}
          找到 0 个聊天工具
        {:else}
          找到 {filteredCount} 个聊天工具 · {filteredLinkedCount} 个已关联
        {/if}
      {:else}
        共 {totalCount} 个聊天工具 · {linkedCount} 个已关联
      {/if}
    </p>
  </div>
</div>
