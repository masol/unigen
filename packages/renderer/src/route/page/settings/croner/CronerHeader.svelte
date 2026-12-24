<!-- packages/renderer/src/route/page/settings/croner/CronerHeader.svelte -->
<!--
  Header 改动：
    - 右侧新增「启用筛选」chip + 清除按钮（X）—— 参考 channels 的筛选布局。
    - 「新建」按钮从 CronerSearchBar 上移到这里。
    - 左侧（图标 / 标题 / 副标题）保持原样不动。
-->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import {
    IconCircleCheck,
    IconClock,
    IconPlus,
    IconX,
  } from "@tabler/icons-svelte";

  let {
    onCreate,
  }: {
    /** 点击「新建」按钮时的回调。 */
    onCreate?: () => void;
  } = $props();

  const onlyEnabled = $derived(cronerStore.onlyEnabled);

  function toggleEnabledFilter(): void {
    cronerStore.onlyEnabled = !cronerStore.onlyEnabled;
  }

  function clearEnabledFilter(): void {
    cronerStore.onlyEnabled = false;
  }
</script>

<header class="shrink-0 border-b border-border/50 px-8 py-6 lg:px-12 lg:py-8">
  <div class="flex min-w-0 items-center gap-4">
    <span
      class="flex size-11 shrink-0 items-center justify-center rounded-xl bg-primary/10 text-primary"
    >
      <IconClock size={24} stroke={1.5} />
    </span>

    <div class="min-w-0 flex-1">
      <h1 class="text-2xl font-semibold tracking-tight text-foreground">
        定时任务
      </h1>
      <p class="mt-1 text-xs text-muted-foreground">
        按设定的时间，自动向指定项目投递消息，驱动周期性的例行工作。
      </p>
    </div>

    <!--
      右侧操作区：启用筛选 chip + 清除 / 新建。
      - chip 本体（`[✓ 已启用 N]`）是 toggle —— 点击在 all / enabled 之间切换；
      - X 按钮位于 chip 内右侧，是「移除筛选条件」，仅在 activated 时可见 ——
        用 `invisible` 保留占位，防止切换时 chip 宽度抖动；
      - 「新建」按钮始终存在，点击打开新建对话框。
    -->
    <div class="flex shrink-0 items-center gap-2">
      <div
        class={[
          "inline-flex h-9 items-center gap-1 rounded-xl border px-3 text-sm font-medium transition-colors",
          onlyEnabled
            ? "border-primary/50 bg-primary/10 text-primary"
            : "border-border/50 bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
        ]}
      >
        <button
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5"
          onclick={toggleEnabledFilter}
          aria-pressed={onlyEnabled}
          aria-label={onlyEnabled
            ? "已启用筛选（点击取消）"
            : "只看已启用（点击启用筛选）"}
          title={onlyEnabled ? "点击取消筛选" : "只看已启用条目"}
        >
          <IconCircleCheck size={14} stroke={2} />
          <span>已启用</span>
          <span class="tabular-nums text-xs">{cronerStore.enabledCount}</span>
        </button>
        <button
          type="button"
          class={[
            "-mr-1 ml-1 cursor-pointer rounded-full p-0.5 transition-colors hover:bg-primary/20",
            !onlyEnabled && "invisible",
          ]}
          onclick={clearEnabledFilter}
          aria-label="清除已启用筛选"
          title="清除筛选"
        >
          <IconX size={12} stroke={2} />
        </button>
      </div>

      <Button
        class="gap-2 rounded-xl"
        onclick={() => onCreate?.()}
        type="button"
      >
        <IconPlus size={16} stroke={1.5} />
        新建
      </Button>
    </div>
  </div>
</header>
