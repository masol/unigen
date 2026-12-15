<!-- packages/renderer/src/lib/components/diagnostics/StatusBarProject.svelte -->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import StatusBarGlobalIndicators from "$lib/components/status-bar/StatusBarGlobalIndicators.svelte";
  import { projectStore } from "$lib/store/project.svelte";
  import { safeApi } from "$lib/utils/api";
  import { IconFolder } from "@tabler/icons-svelte";

  interface Props {
    /** 完整项目路径，用于 title tooltip 与资源管理器定位 */
    path: string;
    /** 已截断的展示路径（如 …/foo/bar） */
    displayPath: string;
    /** 团队模板图标名（来自 RuntimeIcon） */
    activityIcon?: string;
    /** 应用版本号；与无项目态左侧保持一致 */
    appVersion: string;
  }

  let { path, displayPath, activityIcon, appVersion }: Props = $props();

  async function revealInFolder(): Promise<void> {
    if (!path) return;
    await safeApi().system.showItemInFolder({ path });
  }
</script>

<div class="flex w-full min-w-0 items-center justify-between gap-3">
  <!-- 左侧：全局共享区。无项目态 / 项目态统一由同一个组件维护。 -->
  <StatusBarGlobalIndicators {appVersion} />

  <!-- 右侧：项目上下文 + 资源管理器定位（最右）。 -->
  <div class="flex min-w-0 items-center justify-end gap-3">
    {#if activityIcon || projectStore.title}
      <div
        class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
      >
        {#if activityIcon}
          <RuntimeIcon
            name={activityIcon}
            class="size-3.5 shrink-0"
            stroke={1.5}
          />
        {/if}
        {#if projectStore.title}
          <span class="max-w-40 truncate" title={projectStore.title}>
            {projectStore.title}
          </span>
        {/if}
      </div>
    {/if}

    <button
      type="button"
      title={`在资源管理器中显示：${path}`}
      onclick={revealInFolder}
      class="flex min-w-0 max-w-64 items-center gap-1 text-xs text-muted-foreground transition-all duration-200 hover:text-foreground"
    >
      <IconFolder size={14} stroke={1.5} class="shrink-0" />
      <span class="truncate">{displayPath}</span>
    </button>
  </div>
</div>
