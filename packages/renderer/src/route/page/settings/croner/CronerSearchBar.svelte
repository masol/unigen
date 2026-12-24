<!-- packages/renderer/src/route/page/settings/croner/CronerSearchBar.svelte -->
<!--
  改动：
    - 「新建」按钮已上移到 CronerHeader（右上方）。
    - 「清除」按钮保留，但语义收窄为「只清搜索词」（`clearSearch()`）：
      启用筛选有各自的清除入口（Header chip 的 X），二者不打架。
    - 「清除」的显示条件从 `isFiltering`（综合过滤）改为 `hasSearch`（只搜
      索）—— 避免仅启用筛选生效时这里也显示「清除」但点击没反应。
    - 过滤后的已启用数量改用 store 的 `isActive()`，与「已启用」展示语义
      保持一致（没有目标项目的不算已启用）。
-->
<script lang="ts">
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import { IconFilterOff } from "@tabler/icons-svelte";
  import SearchBar from "../_shared/SearchBar.svelte";

  const hasSearch = $derived(cronerStore.searchQuery.trim() !== "");
  const totalCount = $derived(cronerStore.items.length);
  const enabledCount = $derived(cronerStore.enabledCount);
  const filteredCount = $derived(cronerStore.filtered.length);
  const filteredEnabledCount = $derived(
    cronerStore.filtered.filter((item) => cronerStore.isActive(item)).length,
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
          !hasSearch && "invisible",
        ]}
        onclick={() => cronerStore.clearSearch()}
        aria-label="清除搜索"
        title="清除搜索"
      >
        <IconFilterOff size={12} stroke={1.5} />
        清除
      </button>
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
