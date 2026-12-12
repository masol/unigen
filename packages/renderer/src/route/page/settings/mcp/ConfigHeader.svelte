<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import {
    IconLoader2,
    IconPlugConnected,
    IconPlus,
    IconShieldCheck,
    IconUpload,
    IconWorld,
  } from "@tabler/icons-svelte";

  let {
    serverCount = 0,
    enabledCount = 0,
    importing = false,
    onAddServer,
    onImportConfig,
    onShowMarkets,
  }: {
    serverCount?: number;
    enabledCount?: number;
    importing?: boolean;
    onAddServer?: () => void;
    onImportConfig?: () => void;
    onShowMarkets?: () => void;
  } = $props();
</script>

<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div class="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
    <!-- 左：图标 + 标题 + 副标题 + 统计 -->
    <div class="flex min-w-0 items-start gap-4">
      <div
        class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10"
      >
        <IconPlugConnected size={24} stroke={1.5} class="text-primary" />
      </div>

      <div class="min-w-0">
        <h1 class="text-2xl font-semibold tracking-tight text-foreground">
          MCP 服务
        </h1>
        <p class="mt-1 text-xs text-muted-foreground">
          这里是AI的扩展工具配置。 AI 帮你管。 你能查看，也能调整。
        </p>

        <div
          class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          <span class="flex items-center gap-1.5">
            <IconPlugConnected size={14} stroke={1.5} />
            {serverCount} 个服务
          </span>
          <span class="text-border">·</span>
          <span class="flex items-center gap-1.5">
            <IconShieldCheck size={14} stroke={1.5} />
            {enabledCount} 个启用
          </span>
        </div>
      </div>
    </div>

    <!-- 右：市场 / 导入 / 添加 -->
    <div
      class="flex shrink-0 flex-wrap items-center gap-3 self-start sm:self-auto"
    >
      <Button
        variant="ghost"
        size="sm"
        class="h-8 gap-1.5 rounded-xl px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
        onclick={() => onShowMarkets?.()}
      >
        <IconWorld size={16} stroke={1.5} />
        市场
      </Button>

      <Button
        variant="ghost"
        size="sm"
        class="h-8 gap-1.5 rounded-xl px-2 text-xs font-normal text-muted-foreground hover:text-foreground"
        onclick={() => onImportConfig?.()}
        disabled={importing}
      >
        {#if importing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          导入中
        {:else}
          <IconUpload size={16} stroke={1.5} />
          导入配置
        {/if}
      </Button>

      <Button class="gap-2 rounded-xl" onclick={() => onAddServer?.()}>
        <IconPlus size={16} stroke={1.5} />
        添加 MCP 服务
      </Button>
    </div>
  </div>
</header>
