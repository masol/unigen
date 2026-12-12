<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import {
    IconFileZip,
    IconFolderOpen,
    IconLoader2,
    IconRefresh,
    IconSparkles,
    IconWorld,
  } from "@tabler/icons-svelte";

  let {
    installing = false,
    reloadingAll = false,
    reloadAllDisabled = false,
    onInstallLocal,
    onBrowseMarket,
    onOpenDirectory,
    onReloadAll,
  }: {
    installing?: boolean;
    /** 是否正在刷新全部技能。 */
    reloadingAll?: boolean;
    /** 是否有单独技能正在刷新；为 true 时刷新全部不可用。 */
    reloadAllDisabled?: boolean;
    /** 从本地 .zip 技能包安装（打开系统文件选择框）。 */
    onInstallLocal?: () => void;
    /** 浏览技能市场：当前不支持直接网络安装，仅打开市场供下载后手动本地安装。 */
    onBrowseMarket?: () => void;
    onOpenDirectory?: () => void;
    onReloadAll?: () => void;
  } = $props();

  const reloadAllTitle = $derived(
    reloadingAll
      ? "正在刷新全部技能"
      : reloadAllDisabled
        ? "有技能正在刷新，请稍候"
        : "刷新全部技能",
  );

  const reloadAllAriaLabel = $derived(
    reloadingAll ? "正在刷新全部技能" : "刷新全部技能",
  );
</script>

<!--
  页面固定 Header。
  规格：shrink-0 + border-b border-border/50 + px-8 lg:px-12 py-6 lg:py-8。
  左侧图标底座 size-11 rounded-xl bg-primary/10，标题 text-2xl，副标题 text-xs。
  浏览市场按 MCP 页风格降级为左侧图标按钮；搜索 / 筛选 / 计数属于内容区工具条。
-->
<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div
    class="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between"
  >
    <div class="flex min-w-0 items-center gap-4">
      <div
        class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
      >
        <IconSparkles size={24} stroke={1.5} class="text-primary" />
      </div>
      <div class="min-w-0">
        <div class="flex min-w-0 items-center gap-1.5">
          <h1 class="text-2xl font-semibold tracking-tight text-foreground">
            技能
          </h1>
          <Button
            variant="ghost"
            size="icon"
            class="size-8 shrink-0 rounded-xl text-muted-foreground/60 transition-all duration-200 hover:text-foreground"
            aria-label="浏览技能市场"
            title="浏览技能市场，下载技能包后使用本地安装"
            onclick={() => onBrowseMarket?.()}
          >
            <IconWorld size={16} stroke={1.5} />
          </Button>
        </div>
        <p class="mt-1 text-xs text-muted-foreground">
          这里是AI的做事方法。 AI 帮你管。 你能查看，也能调整。
        </p>
      </div>
    </div>

    <div class="flex flex-wrap items-center gap-2 self-start sm:self-auto">
      <Button
        variant="ghost"
        size="icon"
        class="size-9 shrink-0 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
        aria-label="打开技能目录"
        title="打开技能目录"
        onclick={() => onOpenDirectory?.()}
      >
        <IconFolderOpen size={16} stroke={1.5} />
      </Button>

      <Button
        variant="ghost"
        size="icon"
        class="size-9 shrink-0 rounded-xl text-muted-foreground/70 transition-all duration-200 hover:text-foreground"
        aria-label={reloadAllAriaLabel}
        aria-busy={reloadingAll}
        title={reloadAllTitle}
        disabled={reloadingAll || reloadAllDisabled}
        onclick={() => onReloadAll?.()}
      >
        {#if reloadingAll}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
        {:else}
          <IconRefresh size={16} stroke={1.5} />
        {/if}
      </Button>

      <Button
        class="gap-2 rounded-xl"
        disabled={installing}
        aria-busy={installing}
        title="从本地 .zip 技能包安装"
        onclick={() => onInstallLocal?.()}
      >
        {#if installing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          安装中
        {:else}
          <IconFileZip size={16} stroke={1.5} />
          本地安装
        {/if}
      </Button>
    </div>
  </div>
</header>
