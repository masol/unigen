<!-- packages/renderer/src/route/page/settings/croner/CronerHeader.svelte -->
<script lang="ts">
  import { IconClock } from "@tabler/icons-svelte";
</script>

<!--
  与 ChannelsHeader / ExternalHelpManager 的 header 规格一致：
  - 同样的 padding / border-b / 标题字号；
  - size-11 图标底座 + 24px 图标；
  - 不带统计行，避免跨页切换时 header 高差抖动。
-->
<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div class="flex min-w-0 items-center gap-4">
    <span
      class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
    >
      <IconClock size={24} stroke={1.5} />
    </span>

    <div class="min-w-0">
      <h1 class="text-2xl font-semibold tracking-tight text-foreground">
        定时任务
      </h1>
      <p class="mt-1 text-xs text-muted-foreground">
        按设定的时间，自动向指定项目投递消息，驱动周期性的例行工作。
      </p>
    </div>
  </div>
</header>
