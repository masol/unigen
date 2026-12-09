<script lang="ts">
  import { Skeleton } from "$lib/components/ui/skeleton";
  import type { Snippet } from "svelte";
  import CommandCard from "./CommandCard.svelte";
  import EmptyState from "./EmptyState.svelte";
  import { SKELETON_COUNT } from "./constants";
  import type { CommandItem } from "./types";

  type Props = {
    isLoading: boolean;
    items: CommandItem[];
    deletingId?: string | null;
    exportingId?: string | null;
    editingId?: string | null;
    emptyTitle: string;
    emptyDescription: string;
    onUninstall?: (item: CommandItem) => void;
    onExport?: (item: CommandItem) => void;
    onOpenDirectory?: (item: CommandItem) => void;
    onEdit?: (item: CommandItem) => void;
    emptyAction?: Snippet;
  };
  let {
    isLoading,
    items,
    deletingId = null,
    exportingId = null,
    editingId = null,
    emptyTitle,
    emptyDescription,
    onUninstall,
    onExport,
    onOpenDirectory,
    onEdit,
    emptyAction,
  }: Props = $props();

  const GRID =
    "grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4";

  /**
   * skeleton / cards / empty 三态复用同一容器：
   * - skeleton 与 cards 走网格；
   * - empty 走居中布局。
   * 与 `ProjectTypeGrid` 保持同一套“opacity 过渡 + 高度瞬时切换”策略，
   * 避免引入新的布局抖动。高度差异较大的视图切换由“视觉层瞬时切换”承担，
   * 不做动画补间。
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
    {#each items as item (item.command.id)}
      <CommandCard
        command={item.command}
        kind={item.kind}
        deleting={deletingId === item.command.id}
        exporting={exportingId === item.command.id}
        editing={editingId === item.command.id}
        onUninstall={() => onUninstall?.(item)}
        onExport={() => onExport?.(item)}
        onOpenDirectory={() => onOpenDirectory?.(item)}
        onEdit={() => onEdit?.(item)}
      />
    {/each}
  {/if}
</div>
