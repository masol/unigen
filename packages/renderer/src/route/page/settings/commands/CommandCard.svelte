<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import * as Popover from "$lib/components/ui/popover";
  import { getFirstNonEmptyLine } from "$lib/utils/text";
  import {
    IconBox,
    IconFileExport,
    IconFolderOpen,
    IconLoader2,
    IconPencil,
    IconTerminal2,
    IconTrash,
    IconUser,
  } from "@tabler/icons-svelte";
  import type { ChatCommand, CommandKind } from "./types";

  type Props = {
    command: ChatCommand;
    kind: CommandKind;
    deleting?: boolean;
    exporting?: boolean;
    editing?: boolean;
    onUninstall?: () => void;
    onExport?: () => void;
    onOpenDirectory?: () => void;
    onEdit?: () => void;
  };
  let {
    command,
    kind,
    deleting = false,
    exporting = false,
    editing = false,
    onUninstall,
    onExport,
    onOpenDirectory,
    onEdit,
  }: Props = $props();

  const inactive = $derived(deleting || exporting || editing);
  const isBuiltin = $derived(kind === "builtin");
  const isDev = $derived(command.dev === true);

  /** 与 `project-type` 一致：内置 / 我的。 */
  const kindLabel = $derived(isBuiltin ? "内置" : "我的");

  /** 命令展示名优先用 `label`（形如 `/export`），缺失时回落内部 id。 */
  const title = $derived(command.label || command.id);
  /** label 与 id 不同时，把 id 作为副标识展示，便于据此执行命令。 */
  const showId = $derived(!!command.label && command.label !== command.id);

  /**
   * 卡片简介使用 desc 的首个非空行：
   * - 跳过 desc 开头的空行（历史数据与部分命令 `desc` 以 `\n` 开头）；
   * - 首行过长时通过 `line-clamp-2` 允许 wrap 至两行后裁剪；
   * - 短首行通过 `min-h-10` 锁定两行占位，让不同内容宽度的卡片高度一致；
   * - 完整 desc 交由 Popover 呈现，这里不再加原生 `title` tooltip 避免重复。
   */
  const descPreview = $derived(getFirstNonEmptyLine(command.desc));
</script>

<div
  class="group flex h-full flex-col gap-3 rounded-2xl border border-border/50 bg-card p-6 shadow-sm transition-all duration-200 hover:border-border hover:shadow-lg {inactive
    ? 'pointer-events-none opacity-40'
    : ''}"
>
  <div class="min-w-0">
    <div class="flex min-w-0 items-center gap-3">
      <!-- 图标作为详情 Popover 的触发点，避免“整卡点击即弹”的误触。 -->
      <Popover.Root>
        <Popover.Trigger
          class="group/icon flex size-12 shrink-0 items-center justify-center rounded-xl outline-hidden transition-all duration-150 {isBuiltin
            ? 'bg-primary/10 text-primary hover:bg-primary/20'
            : 'bg-muted text-muted-foreground hover:bg-muted/80'} focus-visible:ring-2 focus-visible:ring-primary/40"
          aria-label="查看外援「{title}」详情"
        >
          {#if command.icon}
            <RuntimeIcon name={command.icon} size={24} stroke={1.5} />
          {:else}
            <IconTerminal2 size={24} stroke={1.5} />
          {/if}
        </Popover.Trigger>

        <Popover.Content align="start" class="w-96">
          <Popover.Header>
            <Popover.Title class="wrap-break-word font-mono">
              {title}
            </Popover.Title>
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
                {kindLabel}
              </Badge>
              {#if isDev}
                <Badge
                  variant="outline"
                  class="rounded-lg text-xs font-normal text-muted-foreground"
                >
                  仅开发者可见
                </Badge>
              {/if}
              {#if showId}
                <span
                  class="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground"
                >
                  {command.id}
                </span>
              {/if}
            </div>
          </Popover.Header>

          <Popover.Description
            class="wrap-break-word whitespace-pre-wrap text-sm leading-relaxed"
          >
            {command.desc}
          </Popover.Description>
        </Popover.Content>
      </Popover.Root>

      <div class="min-w-0 flex-1">
        <p class="truncate font-mono text-sm font-medium text-foreground">
          {title}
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
            {kindLabel}
          </Badge>

          {#if isDev}
            <Badge
              variant="outline"
              class="h-4 shrink-0 rounded-md px-1.5 py-0 text-[10px] font-normal text-muted-foreground"
            >
              Dev
            </Badge>
          {/if}

          {#if showId}
            <span
              class="min-w-0 truncate font-mono text-xs text-muted-foreground"
            >
              {command.id}
            </span>
          {/if}
        </div>
      </div>
    </div>

    <!--
      卡片简介：`line-clamp-2` 两行内不裁剪，超出时截断；`min-h-10` 锁定
      两行高度，保证单行、多行与正好两行时卡片高度一致。不使用原生
      `title`，避免与 Popover 的详情展示重复触发。
    -->
    <p
      class="mt-3 line-clamp-2 min-h-10 text-xs leading-relaxed text-muted-foreground"
    >
      {descPreview}
    </p>
  </div>

  <div class="mt-auto flex items-center justify-between gap-3 pt-1">
    <!-- 左下：目录入口 + 编辑；与 `ProjectTypeCard` 位置语义一致。 -->
    <div class="flex min-w-0 items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
        aria-label="打开外援目录"
        title="打开外援目录"
        onclick={() => onOpenDirectory?.()}
      >
        <IconFolderOpen size={16} stroke={1.5} />
      </Button>

      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
        disabled={inactive}
        aria-busy={editing}
        aria-label={editing ? `正在保存 ${title}` : `编辑 ${title}`}
        title="编辑"
        onclick={() => onEdit?.()}
      >
        {#if editing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconPencil size={16} stroke={1.5} />
        {/if}
      </Button>
    </div>

    <div class="flex shrink-0 items-center gap-1">
      <Button
        variant="ghost"
        size="icon"
        class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
        disabled={inactive}
        aria-busy={exporting}
        aria-label={exporting ? `正在导出 ${title}` : `导出 ${title}`}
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
        aria-label={deleting ? `正在卸载 ${title}` : `卸载 ${title}`}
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
