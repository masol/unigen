<script lang="ts">
  import { Skeleton } from "$lib/components/ui/skeleton";
  import autoAnimate from "@formkit/auto-animate";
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
    /** 空状态文案由调用方按 scope + query 计算，Grid 不再猜测语义。 */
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

  // skeleton / empty / cards 三态复用同一个容器，autoAnimate 才能捕获
  // 状态切换与单卡增删；empty 分支需保证有最小高度让 EmptyState 居中。
  const containerClass = $derived(
    isLoading || items.length > 0
      ? GRID
      : "flex min-h-40 items-center justify-center",
  );
</script>

<div use:autoAnimate class={containerClass}>
  {#if isLoading}
    {#each Array(SKELETON_COUNT) as _, i (i)}
      <Skeleton class="h-36 rounded-2xl" />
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
