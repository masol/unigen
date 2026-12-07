<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { safeApi } from "$lib/utils/api";
  import { IconFolder } from "@tabler/icons-svelte";
  import DiagnosticsPopover from "./DiagnosticsPopover.svelte";

  interface Props {
    /** 完整项目路径，用于 title tooltip 与资源管理器定位 */
    path: string;
    /** 已截断的展示路径（如 …/foo/bar） */
    displayPath: string;
    /** 项目模板图标名（来自 RuntimeIcon） */
    activityIcon?: string;
    /** 项目模板描述文本 */
    activityStatusText?: string;
  }

  let { path, displayPath, activityIcon, activityStatusText }: Props = $props();

  async function revealInFolder(): Promise<void> {
    if (!path) return;
    await safeApi().system.showItemInFolder({ path });
  }
</script>

<div class="flex w-full min-w-0 items-center justify-between gap-3">
  <!-- 左侧：项目路径(点击资源管理器定位) + 诊断入口 -->
  <div class="flex min-w-0 items-center gap-3">
    <button
      type="button"
      title={`在资源管理器中显示：${path}`}
      onclick={revealInFolder}
      class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground transition-all duration-200 hover:text-foreground"
    >
      <IconFolder size={14} stroke={1.5} class="shrink-0" />
      <span class="truncate">{displayPath}</span>
    </button>
    <div class="min-w-0 shrink-0">
      <DiagnosticsPopover />
    </div>
  </div>

  <!-- 右侧：项目模板（只作信息展示，不做假可点击）。
       两者都为空时整块隐藏，避免在状态栏留下一个空占位。 -->
  {#if activityIcon || activityStatusText}
    <div class="flex shrink-0 items-center gap-3">
      <div class="flex items-center gap-1 text-xs text-muted-foreground">
        {#if activityIcon}
          <RuntimeIcon name={activityIcon} class="size-3.5" stroke={1.5} />
        {/if}
        {#if activityStatusText}
          <span>{activityStatusText}</span>
        {/if}
      </div>
    </div>
  {/if}
</div>
