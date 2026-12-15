<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import {
    IconKey,
    IconRefresh,
    IconSearch,
    IconX,
  } from "@tabler/icons-svelte";

  let {
    variant = "empty",
    onRefresh,
    onClear,
  }: {
    variant?: "empty" | "filtered";
    onRefresh?: () => void;
    onClear?: () => void;
  } = $props();
</script>

{#if variant === "empty"}
  <div
    class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
  >
    <div class="flex size-16 items-center justify-center rounded-2xl bg-muted">
      <IconKey size={24} stroke={1.5} class="text-muted-foreground" />
    </div>

    <div class="space-y-2 text-center">
      <h3 class="text-lg font-medium">暂无密钥</h3>
      <p class="max-w-md text-sm leading-relaxed text-muted-foreground">
        系统尚未缓冲任何鉴权信息。MCP 授权或其他密钥写入后会出现在这里。
      </p>
    </div>

    <Button class="gap-2 rounded-xl" onclick={() => onRefresh?.()}>
      <IconRefresh size={16} stroke={1.5} />
      刷新列表
    </Button>
  </div>
{:else}
  <div
    class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
  >
    <div class="flex size-16 items-center justify-center rounded-2xl bg-muted">
      <IconSearch size={24} stroke={1.5} class="text-muted-foreground" />
    </div>

    <div class="space-y-2 text-center">
      <h3 class="text-lg font-medium">没有匹配的密钥</h3>
      <p class="text-sm text-muted-foreground">换个关键词试试</p>
    </div>

    <Button class="gap-2 rounded-xl" onclick={() => onClear?.()}>
      <IconX size={16} stroke={1.5} />
      清除搜索
    </Button>
  </div>
{/if}
