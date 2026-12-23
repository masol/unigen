<!-- packages/renderer/src/route/page/settings/croner/CronerSearchBar.svelte -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import { IconFilterOff, IconPlus } from "@tabler/icons-svelte";
  import SearchBar from "../_shared/SearchBar.svelte";

  let {
    onCreate,
  }: {
    /** 点击「新建」按钮时的回调。 */
    onCreate?: () => void;
  } = $props();

  const totalCount = $derived(cronerStore.items.length);
  const enabledCount = $derived(cronerStore.enabledCount);
  const filteredCount = $derived(cronerStore.filtered.length);
  const filteredEnabledCount = $derived(
    cronerStore.filtered.filter((item) => item.enabled).length,
  );
</script>

<div class="flex flex-col gap-3">
  <div class="flex flex-col gap-3 sm:flex-row sm:items-center">
    <div class="min-w-0 flex-1">
      <SearchBar
        bind:value={cronerStore.searchQuery}
        placeholder="搜索定时任务（支持拼音）…"
      />
    </div>

    <div class="flex shrink-0 items-center gap-2 self-start sm:self-auto">
      <button
        type="button"
        class={[
          "flex cursor-pointer items-center gap-1 rounded-lg px-2 py-1 text-xs text-muted-foreground transition-colors duration-200 hover:text-foreground",
          !cronerStore.isFiltering && "invisible",
        ]}
        onclick={() => cronerStore.clearFilters()}
        aria-label="清除搜索"
        title="清除搜索"
      >
        <IconFilterOff size={12} stroke={1.5} />
        清除
      </button>

      <Button
        class="gap-2 rounded-xl"
        onclick={() => onCreate?.()}
        type="button"
      >
        <IconPlus size={16} stroke={1.5} />
        新建
      </Button>
    </div>
  </div>

  <div class="flex min-h-5 items-center">
    <p class="text-xs tabular-nums text-muted-foreground">
      {#if cronerStore.isFiltering}
        {#if filteredCount === 0}
          找到 0 个定时任务
        {:else}
          找到 {filteredCount} 个定时任务 · {filteredEnabledCount} 个已启用
        {/if}
      {:else}
        共 {totalCount} 个定时任务 · {enabledCount} 个已启用
      {/if}
    </p>
  </div>
</div>
