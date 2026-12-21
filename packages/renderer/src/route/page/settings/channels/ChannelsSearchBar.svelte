<!-- packages/renderer/src/route/page/settings/channels/ChannelsSearchBar.svelte -->
<script lang="ts">
  import { IconFilterOff } from "@tabler/icons-svelte";
  import SearchBar from "../_shared/SearchBar.svelte";
  import { channelsStore } from "./channelsStore.svelte";

  // 统计口径统一在组件侧计算，避免依赖 store 派生链
  const totalCount = $derived(channelsStore.items.length);
  const authenticatedCount = $derived(channelsStore.authenticatedCount);
  const filteredCount = $derived(channelsStore.filtered.length);

  /**
   * 过滤结果中的已关联数量。
   *
   * 直接从 `channelsStore.filtered` 计算，**不**依赖 store 侧的
   * `filteredAuthenticatedCount` 派生——避免「派生链跨模块」在首次渲染 /
   * 缓存兜底时返回 undefined，从而在模板上表现为「· 个已关联」的
   * 数字缺失。
   */
  const filteredAuthenticatedCount = $derived(
    channelsStore.filtered.filter((item) => item.authenticated).length,
  );
</script>

<!--
  搜索 / 筛选区（无卡片外壳）。

  与 `commands/ExternalHelpManager` 保持同一视觉节奏：
  - 搜索条 `min-w-0 flex-1`，筛选控件在宽屏靠右；
  - 无卡片背景 / 边框 / 阴影，直接坐落在设置页 Body 的 `space-y-8` 节奏中。

  统计提示行：
  - 与「搜索反馈」位置融合为同一条；
  - 始终渲染、固定高度（`min-h-5`），过滤态仅切换「共 / 找到」措辞与
    数字，结构 / 位置 / 字号保持一致，避免布局跳动；
  - 过滤态 **0 结果**时只显示「找到 0 个聊天工具」——后面的
    「· K 个已关联」在结果为空时没有意义，直接省略（不再渲染空数字）。

  防止显隐抖动：
  - 「清除」按钮始终渲染，无筛选时用 `invisible` 占位；
  - 提示行永不为空，高度稳定。
-->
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
        aria-pressed={channelsStore.showOnlyAuthenticated}
        class={[
          "flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all duration-200",
          channelsStore.showOnlyAuthenticated
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
        ]}
        onclick={() => channelsStore.toggleShowOnlyAuthenticated()}
      >
        仅显示已关联
      </button>

      <!--
        清除按钮：始终渲染以保持横向占位（`invisible` 隐藏），
        避免筛选态切换时「仅显示已关联」与「清除」之间的间距变化。
      -->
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

  <!-- 提示行：始终渲染统计信息；固定高度 + tabular-nums，过滤态仅切换措辞与数字 -->
  <div class="flex min-h-5 items-center">
    <p class="text-xs tabular-nums text-muted-foreground">
      {#if channelsStore.isFiltering}
        {#if filteredCount === 0}
          找到 0 个聊天工具
        {:else}
          找到 {filteredCount} 个聊天工具 · {filteredAuthenticatedCount} 个已关联
        {/if}
      {:else}
        共 {totalCount} 个聊天工具 · {authenticatedCount} 个已关联
      {/if}
    </p>
  </div>
</div>