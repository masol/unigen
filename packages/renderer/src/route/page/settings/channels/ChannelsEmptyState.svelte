<!-- packages/renderer/src/route/page/settings/channels/ChannelsEmptyState.svelte -->
<!--
  通道目录写死，所以「真·空态」不存在；
  唯一空态是「过滤后无匹配」。此组件只表达该类场景。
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
    <h3 class="text-lg font-medium">未找到匹配的聊天工具</h3>
    <p class="text-sm text-muted-foreground">
      尝试更换搜索关键词或调整筛选条件
    </p>
  </div>

  <Button class="gap-2 rounded-xl" onclick={() => onAction?.()}>
    <IconFilterOff size={16} stroke={1.5} />
    清除全部筛选
  </Button>
</div>
