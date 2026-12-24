<!-- packages/renderer/src/route/page/settings/croner/ScheduleKindTrigger.svelte -->
<!--
  单一触发器按钮 + 向上弹出的面板 —— 底部固定 tab 作为 kind 选择器。

  本次升级的关键点：
    1) **等宽**：popover 使用 `--bits-popover-anchor-width` 与触发器等宽，
       视觉上像"触发器的展开版"而不是浮在旁边的独立面板。
    2) **tab 在底部且位置恒定**：panel 采用 flex-col，二级 chips 在上、
       tab 行在下；popover 走 `side="top"` 把底边锚定在触发器的上沿，
       因此 tab 行相对触发器顶部的位移恒定 —— 切换 kind 时不会跳。
    3) **两种 kind 的交互分路**：
       · 简单 kind（interval / once / daily）—— 真正的值在 ScheduleEditor
         的第二列（间隔=Select、单次=DatePicker+time、每天=time）。
         点击对应 tab 后**立即关闭 popover**，把注意力引到第二列。
       · 复杂 kind（weekly / monthly / yearly）—— 二级 chips（星期 / 日期 /
         月份）在本 popover 内配置。点击 tab 后**保持打开**。
    4) **tab 顺序**：间隔（原"每 N 小时"）前置，随后 once / daily / weekly /
       monthly / yearly。
    5) **保障有效值**：
       · 所有多选 chips（weekdays / days / months）**禁止取消到空**——
         拒绝取消时通过 `toast.warning` 给出轻量反馈，避免用户以为点击失效；
       · monthly / yearly 里，日期选中超过 3 个时，日期面板底部右侧出现
         「重置为 1 号」快捷按钮 —— 容器**始终占位**，仅用 `visibility`
         切换（invisible class），出现时不发生高度抖动 / 视觉闪烁。

  与 Dialog 的嵌套（沿用上一版）：
    - `portalProps={{ disabled: true }}` —— 不做 portal，直接渲染在 Dialog
      DOM 内，避免被 Dialog focus trap 当成"dialog 外"拦截。
    - `z-[80]` —— 盖过 DialogContent 的 z-50。
-->
<script lang="ts">
  import * as Popover from "$lib/components/ui/popover";
  import {
    formatDate,
    INTERVAL_HOURS_ALLOWED,
    WEEKDAY_LABEL,
    type ScheduleFormData,
    type ScheduleKind,
  } from "$lib/store/croner/cronerSchedule";
  import { IconChevronDown } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";

  let {
    value = $bindable(),
  }: {
    value: ScheduleFormData;
  } = $props();

  /** Tab 顺序：间隔放最前（用户偏好），随后单次、每天、每周、每月、每年。 */
  const KIND_OPTIONS: ReadonlyArray<{ value: ScheduleKind; label: string }> = [
    { value: "interval", label: "间隔" },
    { value: "once", label: "单次" },
    { value: "daily", label: "每天" },
    { value: "weekly", label: "每周" },
    { value: "monthly", label: "每月" },
    { value: "yearly", label: "每年" },
  ];

  /**
   * 这些 kind 的"真实值"在 ScheduleEditor 第二列里编辑。点击其 tab 后立即
   * 关闭 popover，让用户直接操作第二列（而不是在 popover 里"看完再走"）。
   */
  const SIMPLE_KINDS: ReadonlySet<ScheduleKind> = new Set([
    "interval",
    "once",
    "daily",
  ]);

  /** Popover 的 open 状态由本组件持有，才能编程地"点击 tab 后关闭"。 */
  let open = $state(false);

  function pad2(n: number): string {
    return String(n).padStart(2, "0");
  }

  const timeStr = $derived(`${pad2(value.hour)}:${pad2(value.minute)}`);

  /** 触发器上的摘要 —— 任何字段变化都会即时反映。 */
  const summary = $derived.by(() => {
    const v = value;
    if (v.kind === "once") {
      if (!v.date) return "单次执行（未选日期）";
      return `单次 ${v.date} ${timeStr}`;
    }
    if (v.kind === "daily") return `每天 ${timeStr}`;
    if (v.kind === "weekly") {
      const order = [1, 2, 3, 4, 5, 6, 0];
      const days = order.filter((d) => v.weekdays.includes(d));
      if (days.length === 0) return `每周（未选） ${timeStr}`;
      const labels = days
        .map((d) => WEEKDAY_LABEL[d].replace("周", ""))
        .join("、");
      return `每周 ${labels} ${timeStr}`;
    }
    if (v.kind === "monthly") {
      const days = [...new Set(v.days)]
        .filter((d) => d >= 1 && d <= 31)
        .sort((a, b) => a - b);
      if (days.length === 0) return `每月（未选） ${timeStr}`;
      return `每月 ${days.join("、")} 日 ${timeStr}`;
    }
    if (v.kind === "yearly") {
      const months = [...new Set(v.months)]
        .filter((m) => m >= 1 && m <= 12)
        .sort((a, b) => a - b);
      const days = [...new Set(v.days)]
        .filter((d) => d >= 1 && d <= 31)
        .sort((a, b) => a - b);
      if (months.length === 0 || days.length === 0) return "每年（未选）";
      return `每年 ${months.join("、")} 月 ${days.join("、")} 日 ${timeStr}`;
    }
    if (v.kind === "interval") {
      const n = v.intervalHours;
      if (!Number.isFinite(n)) return "间隔（未填）";
      return n === 1 ? "每小时" : `每 ${n} 小时`;
    }
    return "调度";
  });

  function selectKind(kind: ScheduleKind): void {
    if (value.kind !== kind) {
      value.kind = kind;

      // 为每种新 kind 铺一层合理默认值，避免用户切入后立刻撞到空数组 / NaN。
      if (kind === "once" && !value.date) {
        value.date = formatDate(new Date());
      }
      if (kind === "weekly" && value.weekdays.length === 0) {
        value.weekdays = [1];
      }
      if (kind === "monthly" && value.days.length === 0) {
        value.days = [1];
      }
      if (kind === "yearly") {
        if (value.months.length === 0) value.months = [1];
        if (value.days.length === 0) value.days = [1];
      }
      if (
        kind === "interval" &&
        !INTERVAL_HOURS_ALLOWED.includes(value.intervalHours)
      ) {
        value.intervalHours = 6;
      }
    }

    // 简单 kind → 关闭 popover，把用户导向第二列；复杂 kind → 保持打开，
    // 让用户继续勾星期 / 日期 / 月份。
    if (SIMPLE_KINDS.has(kind)) {
      open = false;
    }
  }

  /** 拒绝「取消最后一项」时按 key 给出人类可读的提示文案。 */
  function lastItemMessage(key: "weekdays" | "days" | "months"): string {
    if (key === "weekdays") return "每周至少选择一天";
    if (key === "months") return "每年至少选择一个月";
    return "至少选择一个日期";
  }

  /**
   * 切换多选 chip。
   *
   * **取消最后一个禁止 + toast 反馈**：
   *  - 当目标数组只剩 1 个元素且操作是"取消"时直接 return —— 保障
   *    weekdays / days / months 始终非空，避免用户不知情下把数组清空导致
   *    `formDataToSchedule` 返回 null、被笼统的"调度设置有误"挡住；
   *  - 但单纯 no-op 会让用户以为点击无效，用 `toast.warning` 轻量告知原因。
   */
  function toggle(key: "weekdays" | "days" | "months", v: number): void {
    const arr = value[key];
    if (arr.includes(v)) {
      if (arr.length <= 1) {
        toast.warning(lastItemMessage(key));
        return;
      }
      value[key] = arr.filter((x) => x !== v);
    } else {
      value[key] = [...arr, v].sort((a, b) => a - b);
    }
  }

  /** 把 days 重置为 [1]（1 号）。 */
  function resetDays(): void {
    value.days = [1];
  }

  function kindTabClass(active: boolean): string {
    return [
      "flex h-7 items-center justify-center rounded-lg border px-2.5 text-xs font-medium transition-colors",
      active
        ? "border-primary bg-primary text-primary-foreground"
        : "border-border/50 bg-background text-muted-foreground hover:bg-muted hover:text-foreground",
    ].join(" ");
  }

  function chipClass(active: boolean): string {
    return [
      "flex h-8 items-center justify-center rounded-lg border px-2 text-xs font-medium transition-colors",
      active
        ? "border-primary/50 bg-primary/10 text-primary"
        : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
    ].join(" ");
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger
    class="bg-input/50 focus-visible:border-ring focus-visible:ring-ring/30 h-9 w-full min-w-0 rounded-3xl border border-transparent px-3 text-sm font-medium transition-[color,box-shadow,background-color] focus-visible:ring-3 outline-none flex items-center justify-between gap-1.5 whitespace-nowrap hover:bg-input/70"
    aria-label="选择调度方式"
  >
    <span class="truncate">{summary}</span>
    <IconChevronDown
      size={14}
      stroke={1.5}
      class="shrink-0 text-muted-foreground"
    />
  </Popover.Trigger>

  <Popover.Content
    side="top"
    align="start"
    portalProps={{ disabled: true }}
    class="z-80 w-(--bits-popover-anchor-width) min-w-72 flex flex-col gap-2 rounded-2xl p-3"
  >
    <!--
      二级区：仅在复杂 kind 下存在（weekly / monthly / yearly）。
      简单 kind 时此区为空 —— tab 仍贴底，因此 tab 相对触发器位置不变。
    -->
    {#if value.kind === "weekly"}
      <div class="space-y-1.5">
        <p class="text-xs text-muted-foreground">选择星期</p>
        <div
          class="grid grid-cols-7 gap-1"
          role="group"
          aria-label="每周的星期"
        >
          {#each [1, 2, 3, 4, 5, 6, 0] as dow (dow)}
            <button
              type="button"
              class={chipClass(value.weekdays.includes(dow))}
              onclick={() => toggle("weekdays", dow)}
              aria-pressed={value.weekdays.includes(dow)}
              title={WEEKDAY_LABEL[dow]}
            >
              {WEEKDAY_LABEL[dow].replace("周", "")}
            </button>
          {/each}
        </div>
      </div>
    {:else if value.kind === "monthly"}
      <div class="space-y-1.5">
        <p class="text-xs text-muted-foreground">选择日期</p>
        <div
          class="grid grid-cols-7 gap-1"
          role="group"
          aria-label="每月的日期"
        >
          {#each Array.from({ length: 31 }, (_, i) => i + 1) as day (day)}
            <button
              type="button"
              class={chipClass(value.days.includes(day))}
              onclick={() => toggle("days", day)}
              aria-pressed={value.days.includes(day)}
              title={`${day} 日`}
            >
              {day}
            </button>
          {/each}
        </div>

        <!--
          「重置为 1 号」快捷按钮 —— 始终渲染、始终占据同样高度；
          通过 `class:invisible` 切换可见性（visibility: hidden）。
          这样 `value.days.length > 3` 从 false → true 时**不会**把
          下方 tab 行 / 整体高度往下顶，弹层不会跳。
        -->
        <div class="flex justify-end pt-0.5">
          <button
            type="button"
            class="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            class:invisible={value.days.length <= 3}
            onclick={resetDays}
            aria-label="重置为 1 号"
            title="重置为每月 1 号"
          >
            重置为 1 号
          </button>
        </div>
      </div>
    {:else if value.kind === "yearly"}
      <div class="space-y-1.5">
        <p class="text-xs text-muted-foreground">选择月份</p>
        <div
          class="grid grid-cols-6 gap-1"
          role="group"
          aria-label="每年的月份"
        >
          {#each Array.from({ length: 12 }, (_, i) => i + 1) as month (month)}
            <button
              type="button"
              class={chipClass(value.months.includes(month))}
              onclick={() => toggle("months", month)}
              aria-pressed={value.months.includes(month)}
              title={`${month} 月`}
            >
              {month} 月
            </button>
          {/each}
        </div>
      </div>

      <div class="h-px bg-border/60"></div>

      <div class="space-y-1.5">
        <p class="text-xs text-muted-foreground">选择日期</p>
        <div
          class="grid grid-cols-7 gap-1"
          role="group"
          aria-label="每年的日期"
        >
          {#each Array.from({ length: 31 }, (_, i) => i + 1) as day (day)}
            <button
              type="button"
              class={chipClass(value.days.includes(day))}
              onclick={() => toggle("days", day)}
              aria-pressed={value.days.includes(day)}
              title={`${day} 日`}
            >
              {day}
            </button>
          {/each}
        </div>

        <!-- 同上：始终占位，`invisible` 切换可见性，避免出现时高度抖动。 -->
        <div class="flex justify-end pt-0.5">
          <button
            type="button"
            class="cursor-pointer rounded-md px-2 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            class:invisible={value.days.length <= 3}
            onclick={resetDays}
            aria-label="重置为 1 号"
            title="重置为每年 1 号"
          >
            重置为 1 号
          </button>
        </div>
      </div>
    {/if}

    <!--
      底部 tab 行：位置不变（由 flex-col 末尾 + popover side=top 锚定在触发器
      顶边）。点击 tab 时：简单 kind → selectKind 里 open=false 自动关闭；
      复杂 kind → 保持打开以编辑二级 chips。
    -->
    <div
      class="flex flex-wrap gap-1 border-t border-border/40 pt-2"
      role="tablist"
      aria-label="调度类型"
    >
      {#each KIND_OPTIONS as opt (opt.value)}
        <button
          type="button"
          role="tab"
          aria-selected={value.kind === opt.value}
          class={kindTabClass(value.kind === opt.value)}
          onclick={() => selectKind(opt.value)}
        >
          {opt.label}
        </button>
      {/each}
    </div>
  </Popover.Content>
</Popover.Root>
