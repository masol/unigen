<script lang="ts" generics="T">
  import { BlockUi } from "$lib/components/ui/block-ui";
  import type { Snippet } from "svelte";
  import SkillPaginationFooter from "./SkillPaginationFooter.svelte";

  let {
    items,
    itemKey,
    blocking = false,
    message = "正在加载…",
    canLoadMore = false,
    loadingMore = false,
    totalLoaded,
    scrollRoot = null,
    onLoadMore,
    card,
  }: {
    items: T[];
    itemKey: (item: T) => string | number;
    blocking?: boolean;
    message?: string;
    canLoadMore?: boolean;
    loadingMore?: boolean;
    totalLoaded?: number;
    scrollRoot?: HTMLElement | null;
    onLoadMore?: () => void;
    card: Snippet<[T]>;
  } = $props();

  /**
   * 容器级淡入：空数据 → 有数据、加载中 → 加载完成时，用 opacity 过渡
   * 给出「内容已就位」的视觉反馈，同时不影响布局。
   *
   * 关键点：
   * - opacity 是合成层属性，不触发 reflow/repaint（除非不透明度真的变化），
   *   绝不参与布局计算 → 卡片不拉伸、不抖动。
   * - 不用 autoAnimate：它会对剩余卡片做 width/height 补间，切换筛选
   *   时卡片被拉伸再弹回（副作用，非收益）。
   * - 不用 Svelte transition:fade：它配合 {#if} 会让元素真的被增删，
   *   父容器高度瞬跳，反而制造闪烁。
   */
  const hasItems = $derived(items.length > 0);

  /**
   * 与父级的 blocking 遮罩协同：
   * - 遮罩期间（blocking=true）内容已经可见，只需保持不透明，让遮罩做视觉冻结；
   * - 无遮罩时容器不透明度由 hasItems 决定（空/有）——但这只影响
   *   「初次出现」的入场，切换筛选时 hasItems 恒为 true，不会重放。
   */
</script>

<div class="space-y-4">
  <BlockUi {blocking} {message} opacity={50} blur>
    <!--
      `transition-opacity duration-150` 是纯 CSS 过渡，只动 opacity。
      初次渲染时 hasItems 已是最终值，不会闪一下；只有「空 → 非空」
      或「非空 → 空」这种状态翻转才会触发过渡（正是我们想要的）。
    -->
    <div
      class={[
        "grid gap-6 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4",
        "transition-opacity duration-150 ease-out",
        hasItems ? "opacity-100" : "opacity-0",
        items.length === 0 && blocking ? "min-h-40" : "",
      ]}
    >
      {#each items as item (itemKey(item))}
        {@render card(item)}
      {/each}
    </div>
  </BlockUi>

  {#if items.length > 0 || canLoadMore}
    <SkillPaginationFooter
      {canLoadMore}
      {loadingMore}
      {totalLoaded}
      {scrollRoot}
      hidden={blocking}
      {onLoadMore}
    />
  {/if}
</div>
