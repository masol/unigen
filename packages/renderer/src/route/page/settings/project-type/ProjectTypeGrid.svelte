<script lang="ts">
  import { Skeleton } from "$lib/components/ui/skeleton";
  import type { Snippet } from "svelte";
  import EmptyState from "./EmptyState.svelte";
  import ProjectTypeCard from "./ProjectTypeCard.svelte";
  import { SKELETON_COUNT } from "./constants";
  import type { clientProjectType } from "./types";

  type Props = {
    isLoading: boolean;
    items: clientProjectType[];
    deletingId?: string | null;
    exportingId?: string | null;
    emptyTitle: string;
    emptyDescription: string;
    onUninstall?: (type: clientProjectType) => void;
    onExport?: (type: clientProjectType) => void;
    emptyAction?: Snippet;
  };
  let {
    isLoading,
    items,
    deletingId = null,
    exportingId = null,
    emptyTitle,
    emptyDescription,
    onUninstall,
    onExport,
    emptyAction,
  }: Props = $props();

  const GRID =
    "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

  /**
   * 容器级淡入：
   * - skeleton → cards → empty 三态通过 CSS opacity transition 平滑过渡；
   * - 不参与布局，父/兄弟元素尺寸不受影响；
   * - 不用 autoAnimate（会对卡片做 width/height 补间，切换筛选时副作用明显）。
   *
   * `hasContent = !isLoading && items.length > 0` 是「有卡片」；
   * 其余（skeleton / empty）走 opacity 淡入淡出。
   *
   * 三态复用同一容器：
   * - skeleton / cards 是网格布局，容器高度由内容决定；
   * - empty 是单元素居中，容器高度由 EmptyState 决定。
   * 因为三态容器高度差异大，直接切 {#if} 会有高度瞬跳。这里让容器
   * 在切换时保持 opacity 过渡；高度的瞬变由「react 到视觉」的时间差
   * 弱化（opacity 150ms 淡入时，用户已看到新布局）。
   *
   * 如果你希望连高度也渐变，需要引入 JS 层动画（如 svelte/motion
   * 的 tweened 或 ResizeObserver + CSS），代价大且容易引入新的抖动，
   * 这里不做。
   */
  const containerClass = $derived(
    isLoading || items.length > 0
      ? GRID
      : "flex min-h-40 items-center justify-center",
  );
</script>

<div class={[containerClass, "transition-opacity duration-150 ease-out"]}>
  {#if isLoading}
    {#each Array(SKELETON_COUNT) as _, i (i)}
      <Skeleton class="h-44 rounded-2xl" />
    {/each}
  {:else if items.length === 0}
    <EmptyState title={emptyTitle} description={emptyDescription}>
      {#if emptyAction}{@render emptyAction()}{/if}
    </EmptyState>
  {:else}
    {#each items as type (type.id)}
      <ProjectTypeCard
        {type}
        deleting={deletingId === type.id}
        exporting={exportingId === type.id}
        onUninstall={() => onUninstall?.(type)}
        onExport={() => onExport?.(type)}
      />
    {/each}
  {/if}
</div>
