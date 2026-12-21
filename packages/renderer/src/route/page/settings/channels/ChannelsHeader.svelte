<!-- packages/renderer/src/route/page/settings/channels/ChannelsHeader.svelte -->
<script lang="ts">
  import { IconDeviceMobileMessage } from "@tabler/icons-svelte";
</script>

<!--
  与 commands/ExternalHelpManager 的 header 完全对齐：
  - 同样的 padding / border-b / 标题字号；
  - size-11 圆角图标底座 + 24px 图标；
  - 不再携带统计行，避免与「外援 / 通道」两页切换时 header 高差抖动。
-->
<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div class="flex min-w-0 items-center gap-4">
    <span
      class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
    >
      <IconDeviceMobileMessage size={24} stroke={1.5} />
    </span>

    <div class="min-w-0">
      <h1 class="text-2xl font-semibold tracking-tight text-foreground">
        聊天工具
      </h1>
      <p class="mt-1 text-xs text-muted-foreground">
        管理关联的聊天工具，您可以通过钉钉、飞书等聊天工具，与指定团队沟通。
      </p>
    </div>
  </div>
</header>
