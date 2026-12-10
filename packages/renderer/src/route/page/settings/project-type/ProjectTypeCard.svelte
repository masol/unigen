<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import * as Popover from "$lib/components/ui/popover";
  import { safeApi } from "$lib/utils/api";
  import {
    IconBox,
    IconFileExport,
    IconFolderOpen,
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

  const isBuiltin = $derived(type.system === true);
  const originLabel = $derived(isBuiltin ? "内置" : "我的");

  const path = $derived(
    typeof type.path === "string" && type.path.trim() ? type.path : null,
  );

  async function openFolder(target: string) {
    await safeApi().system.showItemInFolder({ path: target });
  }
</script>

<!--
  与 SkillCard 视觉与操作对齐。

  Popover 触发点：图标（RuntimeIcon 所在容器），而非整个标题区。
  - 用户点击空白 / 名称 / Badge 区域时没有任何反应是**预期**，因为
    这些区域是纯展示内容；
  - 图标带 hover 微反馈（hover:ring / hover:bg），暗示「可点击看详情」；
  - 避免「用户点白的地方也会弹出 popover」的困惑。
-->
<div
  class="group flex h-full flex-col gap-3 rounded-2xl border border-border/50 bg-card p-6 shadow-sm transition-all duration-200 hover:border-border hover:shadow-lg {inactive
    ? 'pointer-events-none opacity-40'
    : ''}"
>
  <div class="min-w-0">
    <div class="flex min-w-0 items-center gap-3">
      <!--
        图标单独作为 Popover trigger。
        外层 span 提供 hover/active 反馈，用 group/icon 避免和卡片 group 冲突。
        `outline-hidden` + `focus-visible:ring` 保留键盘可达性。
      -->
      <Popover.Root>
        <Popover.Trigger
          class="group/icon flex size-12 shrink-0 items-center justify-center rounded-xl outline-hidden transition-all duration-150 {isBuiltin
            ? 'bg-primary/10 text-primary hover:bg-primary/20'
            : 'bg-muted text-muted-foreground hover:bg-muted/80'} focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-label="查看团队模板「{type.name}」详情"
        >
          <RuntimeIcon name={type.icon} size={24} />
        </Popover.Trigger>

        <Popover.Content align="start" class="w-96">
          <Popover.Header>
            <Popover.Title class="wrap-break-word">{type.name}</Popover.Title>
            <div class="flex flex-wrap items-center gap-2 pt-1">
              <Badge
                variant={isBuiltin ? "outline" : "secondary"}
                class="gap-1 rounded-lg text-xs font-normal {isBuiltin
                  ? 'border-primary/30 bg-primary/10 text-primary'
                  : ''}"
              >
                {#if isBuiltin}
                  <IconBox size={11} stroke={1.5} />
                {:else}
                  <IconUser size={11} stroke={1.5} />
                {/if}
                {originLabel}
              </Badge>
              {#if type.author}
                <span class="text-xs text-muted-foreground">{type.author}</span>
              {/if}
              {#if type.version}
                <span
                  class="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                >
                  v{type.version}
                </span>
              {/if}
            </div>
          </Popover.Header>

          <Popover.Description
            class="wrap-break-word whitespace-pre-wrap text-sm leading-relaxed"
          >
            {type.description}
          </Popover.Description>

          <div class="flex flex-col gap-1 text-xs text-muted-foreground">
            <span class="font-mono break-all">ID: {type.id}</span>
            {#if path}
              <span class="font-mono break-all">路径: {path}</span>
            {/if}
          </div>
        </Popover.Content>
      </Popover.Root>

      <div class="min-w-0 flex-1">
        <p class="truncate text-sm font-medium text-foreground">
          {type.name}
        </p>

        <div class="mt-1 flex min-w-0 items-center gap-1.5">
          <Badge
            variant={isBuiltin ? "outline" : "secondary"}
            class="h-4 shrink-0 gap-1 rounded-md px-1.5 py-0 text-[10px] font-normal {isBuiltin
              ? 'border-primary/30 bg-primary/10 text-primary'
              : ''}"
          >
            {#if isBuiltin}
              <IconBox size={10} stroke={1.5} />
            {:else}
              <IconUser size={10} stroke={1.5} />
            {/if}
            {originLabel}
          </Badge>

          {#if type.author}
            <span class="min-w-0 truncate text-xs text-muted-foreground">
              {type.author}
            </span>
          {/if}
        </div>
      </div>
    </div>

    <p
      class="mt-3 line-clamp-2 min-h-10 text-xs leading-relaxed text-muted-foreground"
    >
      {type.description}
    </p>
  </div>

  <div class="mt-auto flex items-center justify-between gap-3 pt-1">
    <div class="flex min-w-0 items-center gap-1">
      {#if path}
        <Button
          variant="ghost"
          size="icon"
          class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
          aria-label="在文件夹中显示"
          title={path}
          onclick={() => void openFolder(path)}
        >
          <IconFolderOpen size={16} stroke={1.5} />
        </Button>
      {/if}

      {#if type.version}
        <span
          class="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
        >
          v{type.version}
        </span>
      {/if}
    </div>

    <div class="flex shrink-0 items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
        disabled={inactive}
        aria-busy={exporting}
        aria-label={exporting ? `正在导出 ${type.name}` : `导出 ${type.name}`}
        title="导出为 zip"
        onclick={() => onExport?.()}
      >
        {#if exporting}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconFileExport size={16} stroke={1.5} />
        {/if}
      </Button>

      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:bg-destructive/10 hover:text-destructive focus-visible:bg-destructive/10 focus-visible:text-destructive"
        disabled={inactive}
        aria-busy={deleting}
        aria-label={deleting ? `正在卸载 ${type.name}` : `卸载 ${type.name}`}
        title="卸载"
        onclick={() => onUninstall?.()}
      >
        {#if deleting}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconTrash size={16} stroke={1.5} />
        {/if}
      </Button>
    </div>
  </div>
</div>
