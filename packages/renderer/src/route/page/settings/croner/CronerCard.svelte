<!-- packages/renderer/src/route/page/settings/croner/CronerCard.svelte -->
<script lang="ts">
  import { describeSchedule } from "$lib/store/croner/cronerSchedule";
  import type { CronerEntry } from "@app/main/types";
  import {
    IconCircleCheck,
    IconCirclePause,
    IconClock,
    IconPencil,
  } from "@tabler/icons-svelte";
  import AgentDirPicker from "../_shared/AgentDirPicker.svelte";

  let {
    entry,
    onEdit,
    onAgentDirCommit,
    onPickProject,
    onToggleEnabled,
  }: {
    entry: CronerEntry;
    onEdit?: () => void;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
    onToggleEnabled?: () => void;
  } = $props();

  /**
   * 消息摘要：把连续空白折叠为单空格，过长时截断 —— 用于卡片标题的
   * 兜底（name 为空时）与副文本展示。
   *
   * 长文本完整查看交给 `title` 属性（悬停）。
   */
  function truncateMessage(message: string): string {
    const cleaned = message.replace(/\s+/g, " ").trim();
    if (cleaned.length <= 40) return cleaned;
    return `${cleaned.slice(0, 40)}…`;
  }

  const title = $derived(entry.name?.trim() || truncateMessage(entry.message));

  const scheduleText = $derived(describeSchedule(entry.schedule));

  /**
   * 副文本里的消息预览（折叠空白但**不截断**），由外层 CSS `truncate`
   * 控制视觉长度；`title` 属性提供完整内容。
   */
  const messagePreview = $derived(entry.message.replace(/\s+/g, " ").trim());
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    entry.enabled
      ? "bg-card ring-border/50 shadow-sm hover:shadow-md"
      : "bg-card/60 ring-border/30",
  ]}
>
  <div class="flex items-center gap-4 px-5 py-4">
    <div class="flex min-w-0 flex-1 items-center gap-3">
      <div
        class={[
          "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
          entry.enabled ? "bg-primary/10" : "bg-muted",
        ]}
      >
        <IconClock
          size={20}
          stroke={1.5}
          class={entry.enabled ? "text-primary" : "text-muted-foreground/50"}
        />
      </div>

      <div class="min-w-0 flex-1">
        <div class="flex min-w-0 flex-wrap items-center gap-2">
          <span
            class={[
              "min-w-0 truncate text-base font-medium transition-colors duration-200",
              !entry.enabled && "opacity-60",
            ]}
            title={entry.message}
          >
            {title}
          </span>

          <!--
            状态指示（启用 / 暂停）：可直接点击切换。
            - 图标 12px + 固定宽度文字，避免切换时布局抖动；
            - 处于未启用时配色更弱，视觉上"降权"。
            - 走 onToggleEnabled 回调 → store.toggleEnabled → 服务端 update。
          -->
          <button
            type="button"
            class={[
              "inline-flex shrink-0 cursor-pointer items-center gap-1 text-[11px] leading-none transition-colors",
              entry.enabled
                ? "text-green-600 hover:text-green-700"
                : "text-muted-foreground/70 hover:text-muted-foreground",
            ]}
            onclick={() => onToggleEnabled?.()}
            title={entry.enabled ? "已启用，点击暂停" : "已暂停，点击启用"}
            aria-label={entry.enabled ? "暂停任务" : "启用任务"}
          >
            {#if entry.enabled}
              <IconCircleCheck size={12} stroke={2} />
            {:else}
              <IconCirclePause size={12} stroke={2} />
            {/if}
            <span class="inline-block min-w-12">
              {entry.enabled ? "已启用" : "已暂停"}
            </span>
          </button>
        </div>

        <!--
          副文本：调度摘要 + 消息摘要。整段单行（truncate），完整内容走 title。
        -->
        <p class="truncate text-xs text-muted-foreground" title={entry.message}>
          <span class="font-mono">{scheduleText}</span>
          {#if messagePreview}
            <span class="text-muted-foreground/60"> · </span>
            {messagePreview}
          {/if}
        </p>
      </div>
    </div>

    <div class="flex shrink-0 items-center gap-3">
      <!-- 项目选择器（内联，允许不同条目选择相同项目：不传 excludePaths） -->
      <AgentDirPicker
        value={entry.agentDir}
        onCommit={(v) => onAgentDirCommit?.(v)}
        onPickProject={() => onPickProject?.()}
      />

      <!-- 编辑按钮：打开编辑对话框（整体覆盖修改） -->
      <button
        type="button"
        class="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        onclick={() => onEdit?.()}
        title="编辑任务"
        aria-label="编辑任务"
      >
        <IconPencil size={16} stroke={1.5} />
      </button>
    </div>
  </div>
</div>
