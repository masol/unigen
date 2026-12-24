<!-- packages/renderer/src/route/page/settings/croner/CronerEmptyState.svelte -->
<!--
  只表达「过滤后无匹配」这一场景；「真·空数据」由页面内联处理。
  文案用「筛选」而非「搜索关键词」—— 空态现在可能来自 enabled 筛选，
  不再只是搜索词问题。
-->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { IconFilterOff, IconSearch } from "@tabler/icons-svelte";

  let {
    onAction,
  }: {
    onAction?: () => void;
  } = $props();
</script>

<div
  class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
>
  <div class="flex size-16 items-center justify-center rounded-2xl bg-muted">
    <IconSearch size={24} stroke={1.5} class="text-muted-foreground" />
  </div>

  <div class="space-y-2 text-center">
    <h3 class="text-lg font-medium">未找到匹配的定时任务</h3>
    <p class="text-sm text-muted-foreground">尝试调整筛选条件或搜索关键词</p>
  </div>

  <Button class="gap-2 rounded-xl" onclick={() => onAction?.()}>
    <IconFilterOff size={16} stroke={1.5} />
    清除筛选
  </Button>
</div>
