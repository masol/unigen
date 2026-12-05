<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import {
    IconBox,
    IconFileExport,
    IconLoader2,
    IconTrash,
    IconUser,
  } from "@tabler/icons-svelte";
  import type { clientProjectType } from "./types";

  type Props = {
    type: clientProjectType;
    deleting?: boolean;
    exporting?: boolean;
    onUninstall?: () => void;
    onExport?: () => void;
  };
  let {
    type,
    deleting = false,
    exporting = false,
    onUninstall,
    onExport,
  }: Props = $props();

  const inactive = $derived(deleting || exporting);

  /** system: true => 内置(随应用提供)；false => 我的(用户安装)。 */
  const isBuiltin = $derived(type.system === true);
  const originLabel = $derived(isBuiltin ? "内置" : "我的");
  const originHint = $derived(
    isBuiltin ? "内置项目类型：随应用提供" : "我的项目类型：由你安装",
  );
</script>

<div
  class="group relative flex h-full flex-col gap-3 rounded-2xl border p-5 shadow-sm transition-all duration-200 ease-out {isBuiltin
    ? 'border-primary/20 bg-primary/3 hover:border-primary/35 hover:bg-primary/5 hover:shadow-md'
    : 'border-border/50 bg-card hover:border-border hover:shadow-md'} {inactive
    ? 'pointer-events-none opacity-40'
    : ''}"
>
  <!-- 悬停/聚焦时出现的导出与卸载操作（内置同样可卸载，不做隐藏） -->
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
      class="flex size-12 shrink-0 items-center justify-center rounded-xl {isBuiltin
        ? 'bg-primary/10 text-primary'
        : 'bg-muted text-muted-foreground'}"
    >
      <RuntimeIcon name={type.icon} size={24} />
    </span>

    <div class="min-w-0 flex-1 pr-14">
      <!-- 名称独占一行，徽章下移；名称始终能完整展示（长文本 truncate + tooltip） -->
      <p
        class="truncate text-sm font-semibold text-foreground"
        title={type.name}
      >
        {type.name}
      </p>

      <div class="mt-1 flex min-w-0 items-center gap-1.5">
        <Badge
          variant={isBuiltin ? "outline" : "secondary"}
          class="h-4 shrink-0 gap-1 rounded-md px-1.5 py-0 text-[10px] font-normal {isBuiltin
            ? 'border-primary/30 bg-primary/10 text-primary'
            : ''}"
          title={originHint}
        >
          {#if isBuiltin}
            <IconBox size={10} stroke={1.5} />
          {:else}
            <IconUser size={10} stroke={1.5} />
          {/if}
          {originLabel}
        </Badge>

        {#if type.author}
          <span
            class="min-w-0 truncate text-xs text-muted-foreground"
            title={type.author}
          >
            {type.author}
          </span>
        {/if}
      </div>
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
