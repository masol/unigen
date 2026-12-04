<!-- packages/renderer/src/route/page/settings/project-type/ProjectTypeCard.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { IconFileExport, IconLoader2, IconTrash } from "@tabler/icons-svelte";
  import type { ProjectType } from "./types";

  type Props = {
    type: ProjectType;
    deleting?: boolean;
    exporting?: boolean;
    disabled?: boolean;
    onUninstall?: () => void;
    onExport?: () => void;
  };
  let {
    type,
    deleting = false,
    exporting = false,
    disabled = false,
    onUninstall,
    onExport,
  }: Props = $props();

  const inactive = $derived(deleting || exporting || disabled);
</script>

<div
  class="group relative flex h-full flex-col gap-3 rounded-2xl border border-border/50 bg-card p-5 shadow-sm transition-all duration-200 hover:border-border hover:shadow-md {inactive
    ? 'pointer-events-none opacity-40'
    : ''}"
>
  <!-- 悬停/聚焦显示的导出与卸载操作 -->
  <div
    class="absolute right-2 top-2 flex items-center gap-1 opacity-0 transition-opacity duration-200 focus-within:opacity-100 group-hover:opacity-100"
  >
    <button
      type="button"
      onclick={onExport}
      disabled={inactive}
      aria-label="导出 {type.name} 为 zip"
      title="导出为 zip"
      class="flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-200 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {#if exporting}
        <IconLoader2 size={14} stroke={1.5} class="animate-spin" />
      {:else}
        <IconFileExport size={14} stroke={1.5} />
      {/if}
    </button>

    <button
      type="button"
      onclick={onUninstall}
      disabled={inactive}
      aria-label="卸载 {type.name}"
      title="卸载"
      class="flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors duration-200 hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {#if deleting}
        <IconLoader2 size={14} stroke={1.5} class="animate-spin" />
      {:else}
        <IconTrash size={14} stroke={1.5} />
      {/if}
    </button>
  </div>

  <div class="flex items-start gap-3">
    <span
      class="flex size-12 shrink-0 items-center justify-center rounded-xl bg-muted text-muted-foreground"
    >
      <RuntimeIcon name={type.icon} size={24} />
    </span>
    <div class="min-w-0 flex-1 space-y-0.5 pr-14">
      <p class="truncate text-sm font-semibold text-foreground">{type.name}</p>
      {#if type.author}
        <p class="truncate text-xs text-muted-foreground">{type.author}</p>
      {/if}
    </div>
  </div>

  <p class="line-clamp-2 text-xs leading-relaxed text-muted-foreground">
    {type.description}
  </p>

  {#if type.version}
    <div class="mt-auto pt-1">
      <span
        class="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
      >
        v{type.version}
      </span>
    </div>
  {/if}
</div>
