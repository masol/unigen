<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import {
    IconBox,
    IconLoader2,
    IconPlus,
    IconSearch,
    IconSparkles,
    IconUser,
    IconX,
  } from "@tabler/icons-svelte";
  import SkillMarketGuide from "./SkillMarketGuide.svelte";
  import type { SkillScope } from "./skillStore.svelte";

  let {
    variant = "empty",
    scope = "all",
    installing = false,
    onAction,
    onOpenMarket,
  }: {
    /** empty：一个技能都没有；filtered：搜索无结果；scope：当前来源筛选为空。 */
    variant?: "empty" | "filtered" | "scope";
    scope?: SkillScope;
    installing?: boolean;
    onAction?: () => void;
    onOpenMarket?: (url: string) => void;
  } = $props();
</script>

{#if variant === "empty"}
  <div class="animate-fade-in space-y-8">
    <div class="flex flex-col items-center justify-center space-y-4 py-8">
      <div
        class="flex size-16 items-center justify-center rounded-2xl bg-muted"
      >
        <IconSparkles size={24} stroke={1.5} class="text-muted-foreground" />
      </div>

      <div class="space-y-1 text-center">
        <h3 class="text-lg font-medium">尚未安装技能</h3>
        <p class="text-sm text-muted-foreground">
          浏览技能市场下载技能包，再从本地安装以扩展 Agent 的能力
        </p>
      </div>

      <Button
        class="gap-2 rounded-xl"
        disabled={installing}
        aria-busy={installing}
        onclick={() => onAction?.()}
      >
        {#if installing}
          <IconLoader2 size={16} stroke={1.5} class="animate-spin" />
          安装中
        {:else}
          <IconPlus size={16} stroke={1.5} />
          本地安装
        {/if}
      </Button>
    </div>

    <SkillMarketGuide onOpen={onOpenMarket} />
  </div>
{:else if variant === "filtered"}
  <div
    class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
  >
    <div class="flex size-16 items-center justify-center rounded-2xl bg-muted">
      <IconSearch size={24} stroke={1.5} class="text-muted-foreground" />
    </div>

    <div class="space-y-2 text-center">
      <h3 class="text-lg font-medium">没有匹配的技能</h3>
      <p class="text-sm text-muted-foreground">换个关键词试试</p>
    </div>

    <Button class="gap-2 rounded-xl" onclick={() => onAction?.()}>
      <IconX size={16} stroke={1.5} />
      清除搜索
    </Button>
  </div>
{:else}
  <div
    class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
  >
    <div class="flex size-16 items-center justify-center rounded-2xl bg-muted">
      {#if scope === "user"}
        <IconUser size={24} stroke={1.5} class="text-muted-foreground" />
      {:else}
        <IconBox size={24} stroke={1.5} class="text-muted-foreground" />
      {/if}
    </div>

    <div class="space-y-2 text-center">
      <h3 class="text-lg font-medium">
        {scope === "user" ? "还没有你安装的技能" : "暂无内置技能"}
      </h3>
      <p class="text-sm text-muted-foreground">
        {scope === "user"
          ? "从技能市场下载并本地安装的技能会出现在这里"
          : "内置技能随应用提供，当前应用未包含任何内置技能"}
      </p>
    </div>

    <Button class="gap-2 rounded-xl" onclick={() => onAction?.()}>
      <IconX size={16} stroke={1.5} />
      查看全部技能
    </Button>
  </div>
{/if}
