<!-- packages/renderer/src/route/page/settings/croner/CronerEmptyState.svelte -->
<!--
  只表达「过滤后无匹配」这一场景；
  「真·空数据」（还没创建任何任务）的空态由页面内联处理
  （需要引导用户点「新建」按钮，而按钮在 SearchBar 里，不在本组件的作用域）。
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
    <p class="text-sm text-muted-foreground">尝试更换搜索关键词</p>
  </div>

  <Button class="gap-2 rounded-xl" onclick={() => onAction?.()}>
    <IconFilterOff size={16} stroke={1.5} />
    清除搜索
  </Button>
</div>
