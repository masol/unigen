<!-- packages/renderer/src/route/page/settings/croner/CronerCard.svelte -->
<!--
  卡片改动：
    1. 左侧固定操作区：状态切换 / 编辑 / 删除固定在最左，名称区域 flex-1
       且 min-w-16 + truncate，名称长度变化不会推动任何按钮。
    2. 左侧图标按 scheduleIconKind 变化。
    3. 名称回退「未命名」；使用 block + w-full + truncate，并设置 min-w-16。
    4. 「已启用」的显示条件收紧为 enabled && agentDir 非空；无目录时点击
       状态按钮只聚焦项目选择器，不申请启动。
    5. 副文本区新增只读 `session` 徽章：用 `·` 与调度摘要并排一行，
       schedule 优先截断、徽章恒可见；hover 展示完整 session 值，
       不可交互、不抢焦点。
-->
<script lang="ts">
  import {
    describeSchedule,
    scheduleIconKind,
    type ScheduleIconKind,
  } from "$lib/store/croner/cronerSchedule";
  import type { CronerEntry } from "@app/main/types";
  import {
    IconCalendar,
    IconCalendarEvent,
    IconCalendarMonth,
    IconCalendarWeek,
    IconCircleCheck,
    IconCirclePause,
    IconClock,
    IconPencil,
    IconRepeat,
    IconSun,
    IconTrash,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";
  import AgentDirPicker from "../_shared/AgentDirPicker.svelte";
  import CronerSessionBadge from "./CronerSessionBadge.svelte";

  let {
    entry,
    onEdit,
    onAgentDirCommit,
    onPickProject,
    onToggleEnabled,
    onDelete,
  }: {
    entry: CronerEntry;
    onEdit?: () => void;
    onAgentDirCommit?: (agentDir: string) => void;
    onPickProject?: () => void;
    onToggleEnabled?: () => void;
    onDelete?: () => void;
  } = $props();

  /**
   * 卡片的标题：
   *   - 有 name → 使用 name
   *   - 无 name → 显示「未命名」占位
   */
  const title = $derived(entry.name?.trim() || "未命名");

  const scheduleText = $derived(describeSchedule(entry.schedule));

  /** 调度语义 → 图标分类。 */
  const iconKind = $derived<ScheduleIconKind>(scheduleIconKind(entry.schedule));

  /** 各调度类型的图标映射。 */
  const ICON_MAP: Record<ScheduleIconKind, typeof IconClock> = {
    interval: IconRepeat,
    once: IconCalendarEvent,
    daily: IconSun,
    weekly: IconCalendarWeek,
    monthly: IconCalendarMonth,
    yearly: IconCalendar,
    custom: IconClock,
  };

  const IconComponent = $derived(ICON_MAP[iconKind]);

  /** agentDir 是否已填 —— 决定「启用 / 暂停」按钮点击后的实际行为。 */
  const hasAgentDir = $derived(entry.agentDir.trim() !== "");

  /**
   * 卡片上显示为「已启用」的最低条件：
   *   - enabled=true（用户启用意图）
   *   - agentDir 非空（已选择目标项目）
   *
   * 没有目标项目时，即便历史数据仍是 enabled=true，也不能显示为已启用；
   * 否则点击状态按钮会变回「暂停」，语义与用户直觉相反。
   */
  const isActive = $derived(entry.enabled && hasAgentDir);

  /**
   * AgentDirPicker 的外层容器 ref —— 用于「未选项目时点击启用」时聚焦并触发
   * 它的触发按钮（进而打开项目选择面板）。
   */
  let pickerWrapperEl: HTMLDivElement | null = $state(null);

  function focusPicker(): void {
    const el = pickerWrapperEl;
    if (!el) {
      toast.warning("请先选择目标项目");
      return;
    }
    // 优先聚焦带 aria-haspopup 的触发器（Popover / Dropdown 语义）；
    // 退化到第一个 button，保证在 picker 未使用 aria-haspopup 时也能聚焦。
    const trigger =
      el.querySelector<HTMLElement>("button[aria-haspopup]") ??
      el.querySelector<HTMLElement>("button");
    if (!trigger) {
      // 极端场景：picker 结构走了非常规布局，找不到可聚焦的 trigger。
      // 不能再静默 return —— 用户点击"已暂停"以为能启用，结果毫无反应。
      toast.warning("请先选择目标项目");
      return;
    }
    trigger.focus();
    trigger.click();
  }

  /**
   * 启用 / 暂停按钮的点击处理。
   *
   *   - 已启用 → 直接暂停；
   *   - 未启用 + 未选项目 → 聚焦项目选择器，不发起「申请启动」；
   *   - 未启用 + 已选项目 → 走 onToggleEnabled → 主进程真正申请启动
   *     （无法启用时由 cronerStore.toggleEnabled 给出 toast.warning 反馈）。
   */
  function handleEnableToggleClick(): void {
    if (isActive) {
      onToggleEnabled?.();
      return;
    }
    if (!hasAgentDir) {
      focusPicker();
      return;
    }
    onToggleEnabled?.();
  }

  function getEnableTooltip(): string {
    if (isActive) return "已启用，点击暂停";
    if (!hasAgentDir) return "请先选择目标项目";
    return "点击启用";
  }

  function getEnableAriaLabel(): string {
    if (isActive) return "暂停任务";
    if (!hasAgentDir) return "选择目标项目";
    return "启用任务";
  }
</script>

<div
  class={[
    "group relative rounded-xl ring-1 transition-all duration-200",
    isActive
      ? "bg-card ring-border/50 shadow-sm hover:shadow-md"
      : "bg-card/60 ring-border/30",
  ]}
>
  <div class="flex items-center gap-3 px-5 py-4">
    <!--
      左侧固定操作区：
        - 状态切换 / 编辑 / 删除固定在最左；
        - 它们宽度固定，不随名称内容变化；
        - 名称区域在右侧以 flex-1 吸收剩余宽度，长度变化不会推动这里的按钮。
    -->
    <div class="flex shrink-0 items-center gap-1">
      <button
        type="button"
        class={[
          "inline-flex min-w-16 shrink-0 cursor-pointer items-center gap-1 text-[11px] leading-none transition-colors",
          isActive
            ? "text-green-600 hover:text-green-700"
            : "text-muted-foreground/70 hover:text-muted-foreground",
        ]}
        onclick={handleEnableToggleClick}
        title={getEnableTooltip()}
        aria-label={getEnableAriaLabel()}
      >
        {#if isActive}
          <IconCircleCheck size={12} stroke={2} />
        {:else}
          <IconCirclePause size={12} stroke={2} />
        {/if}
        <span class="inline-block min-w-12">
          {isActive ? "已启用" : "已暂停"}
        </span>
      </button>

      <!-- 编辑按钮 -->
      <button
        type="button"
        class="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        onclick={() => onEdit?.()}
        title="编辑任务"
        aria-label="编辑任务"
      >
        <IconPencil size={16} stroke={1.5} />
      </button>

      <!-- 删除按钮：二次确认交给 croner.svelte 的 handleDelete -->
      <button
        type="button"
        class="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
        onclick={() => onDelete?.()}
        title="删除任务"
        aria-label="删除任务"
      >
        <IconTrash size={16} stroke={1.5} />
      </button>
    </div>

    <div
      class={[
        "flex size-10 shrink-0 items-center justify-center rounded-lg transition-colors duration-200",
        isActive ? "bg-primary/10" : "bg-muted",
      ]}
    >
      <IconComponent
        size={20}
        stroke={1.5}
        class={isActive ? "text-primary" : "text-muted-foreground/50"}
      />
    </div>

    <!--
      文本区：
        - `min-w-16 flex-1` 给名称区域一个最小宽度并吸收剩余空间；
        - 名称 `block w-full truncate`，短名 / 长名切换时占位宽度稳定；
        - 过长名称在自身宽度内省略，不会挤压左侧按钮或右侧项目选择器。

      副文本区行（本次新增 session 徽章）：
        - `flex min-w-0` 作为容器 —— `min-w-0` 是必须的，否则内部
          truncate 不生效（flex 项默认 `min-width: auto`）；
        - 调度摘要 `min-w-0 flex-1 truncate`：**优先被截断**，保证徽章恒稳；
        - `·` 分隔符用 `aria-hidden`：仅是视觉分隔，不该被读屏器读出；
        - `CronerSessionBadge shrink-0` 只读、不可交互、不抢焦点，
          hover 时通过 title 展示完整 session 值（见组件自身注释）。
    -->
    <div class="min-w-16 flex-1">
      <span
        class={[
          "block w-full truncate text-base font-medium transition-colors duration-200",
          !isActive && "opacity-60",
        ]}
        {title}
      >
        {title}
      </span>

      <div
        class="flex min-w-0 items-center gap-x-1.5 text-xs text-muted-foreground"
      >
        <span class="min-w-0 flex-1 truncate font-mono" title={scheduleText}>
          {scheduleText}
        </span>
        <span class="shrink-0 text-muted-foreground/30" aria-hidden="true">
          ·
        </span>
        <CronerSessionBadge session={entry.session} class="shrink-0" />
      </div>
    </div>

    <!-- 项目选择器：包一层 div 以便上面 focusPicker() 精确聚焦到它的 trigger -->
    <div class="flex shrink-0 items-center" bind:this={pickerWrapperEl}>
      <AgentDirPicker
        value={entry.agentDir}
        onCommit={(v) => onAgentDirCommit?.(v)}
        onPickProject={() => onPickProject?.()}
      />
    </div>
  </div>
</div>
