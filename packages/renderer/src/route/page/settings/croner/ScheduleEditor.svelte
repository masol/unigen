<!-- packages/renderer/src/route/page/settings/croner/ScheduleEditor.svelte -->
<!--
  调度区 3 列 Grid 编排（无文字列标题，仅 aria-label）：

    第 1 列：ScheduleKindTrigger —— 单触发器 + 向上弹出 panel；panel 底部
              tab 完成 kind 一级选择（复杂 kind 含二级：星期 / 日期 / 月份）。
    第 2 列：时间 / 间隔 —— 按 kind 分组件渲染：
                · once     → DatePicker（只选日期）+ TimePicker（12 小时制 + 上午/下午）
                             并排一行，日期与时刻可独立调整。
                · interval → Select（枚举：1 / 2 / 3 / 4 / 6 / 8 / 12 小时）。
                · 其他      → TimePicker（12 小时制 + 上午/下午）
    第 3 列：有效期 —— 周期性时显示 ValidityPopover（直接日期选择）；
              单次时空占位（Grid 第三列保留，防止 layout 抖动）。

  布局要点：
    - 列宽比例 2:2:1（2 列比上一版多给一档），给"日期 + 时刻"并排足够的空间。
    - 所有浮层（DatePicker / Select / ValidityPopover / TimePicker）都往上弹 ——
      用 `placement="topLeft"` 或 `side="top"`。避免下拉遮挡表单下方内容。
    - once 模式的日期和时刻**同一行**渲染（flex-row + gap-2）—— 单次 = 一个
      时间点，视觉上就应该是"一行即可"，也避免切换 kind 时布局上下来回跳动。

  DatePicker 在 Dialog 内的嵌套：
    - DatePicker 内部的 Popover 需要显式 `portalProps={{ disabled: true }}`，
      否则 bits-ui / Dialog focus trap 会把 popover 判定为"dialog 外"；
    - 叠加 `contentClass="z-[80]"` 盖过 DialogContent 默认的 z-50。

  fixedWeeks：
    - 单次日历暴露了「上个月 / 下个月」导航与 outside-day 点击，月份切换时
      网格行数会在 5 / 6 周之间变化。高度一抖，下一次点击坐标就会错位（用户
      「点不到」）。
    - 与 ValidityPopover 里的 Calendar 对齐，统一开启 `fixedWeeks` —— 网格
      永远渲染 6 周（含非本月的整行），高度恒定，连续翻页 / 点邻近月份的日期
      都不再位移。

  TimePicker：
    - 替换原生 `<input type="time">`，解决两件事：
        1) AM/PM 文案不再随系统 locale 漂移，统一为「上午 / 下午」；
        2) 弹层方向可控 —— 用 Popover `side="top"` 向上弹，与同排其它浮层一致。
    - 数据契约不变：`value.hour` / `value.minute` 仍为 0-23 / 0-59 的 24 小时制
      数字；12 小时制只是 UI 层表示。

  错误区：
    - `error` 与 `validityError` 分别预留一行高度。即使当前无错误也保留占位，
      避免错误出现 / 消失造成布局抖动。
-->
<script lang="ts">
  import { DatePicker } from "$lib/components/ui/date-picker";
  import * as Select from "$lib/components/ui/select";
  import {
    INTERVAL_HOURS_ALLOWED,
    type ScheduleFormData,
  } from "$lib/store/croner/cronerSchedule";
  import ScheduleKindTrigger from "./ScheduleKindTrigger.svelte";
  import TimePicker from "./TimePicker.svelte";
  import ValidityPopover from "./ValidityPopover.svelte";

  let {
    value = $bindable(),
    startAt = $bindable(""),
    stopAt = $bindable(""),
    error,
    validityError,
  }: {
    value: ScheduleFormData;
    startAt: string;
    stopAt: string;
    error?: string;
    validityError?: string;
  } = $props();

  const isOnce = $derived(value.kind === "once");
  const isInterval = $derived(value.kind === "interval");
  const isPeriodic = $derived(!isOnce);

  /**
   * once 模式的日期回调。
   *
   * DatePicker 的 `onValueChange` 会回传 `string | Date | null`：
   *  - string  → `YYYY-MM-DD`（或 `YYYY-MM-DDTHH:mm`）；取前 10 位作为 date；
   *  - null / 空 → 清空（校验会拦截）。
   */
  function onOnceDateChange(v: unknown): void {
    if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}/.test(v)) {
      value.date = v.slice(0, 10);
    } else {
      value.date = "";
    }
  }

  /** 「每 N 小时」的展示文案：1 小时读作"每小时"，其余读作"每 N 小时"。 */
  function formatInterval(hours: number): string {
    return hours === 1 ? "每小时" : `每 ${hours} 小时`;
  }

  /**
   * Select 当前值：落在合法枚举里给对应数字的字符串，否则空串 `""`
   * （bits-ui 单选 value 用 `''` 表示"未选择"）。
   */
  const intervalSelectValue = $derived(
    INTERVAL_HOURS_ALLOWED.includes(value.intervalHours)
      ? String(value.intervalHours)
      : "",
  );

  /**
   * Select 值变更。配合 Root 的 `type="single"`，类型是 `(v: string) => void`。
   * 空串是 bits-ui 的"未选择"，直接忽略；非空必须落在枚举内才写回。
   */
  function onIntervalChange(v: string): void {
    if (!v) return;
    const n = Number(v);
    if (Number.isFinite(n) && INTERVAL_HOURS_ALLOWED.includes(n)) {
      value.intervalHours = n;
    }
  }
</script>

<div class="space-y-2">
  <div
    class="grid grid-cols-[minmax(0,2fr)_minmax(0,2fr)_minmax(0,1fr)] items-start gap-3"
  >
    <!-- 第 1 列：单一触发器 + 向上弹出 panel（底部 tab） -->
    <div class="min-w-0">
      <ScheduleKindTrigger bind:value />
    </div>

    <!-- 第 2 列：时间 / 间隔（按 kind 渲染不同组件） -->
    <div class="min-w-0">
      {#if isOnce}
        <!--
          once：日期和时刻并排一行（flex-row + gap-2）。
            · DatePicker 只选日期（去掉了内嵌的 TimeColumns：英文文案 + 依赖
              Popover 的四重嵌套，历史上出过几版焦点问题）；
            · 时刻走 TimePicker —— 12 小时制 + 「上午 / 下午」文案 + 向上弹
              的 popover（details 见 TimePicker 头注释）；
            · DatePicker placement 显式设为 topLeft，保证弹出不遮表单/按钮；
            · Dialog 嵌套：portalProps disabled + z-[80] —— 与
              ScheduleKindTrigger / ValidityPopover 同一套处理，否则 popover
              会被 Dialog focus trap 视作"dialog 外"，甚至被 DialogContent 的
              默认 z-50 背景盖住；
            · fixedWeeks：与 ValidityPopover 里的 Calendar 保持一致 —— 固定
              6 周（含非本月整行），避免翻月时 5/6 周高度抖动导致连续点击时
              坐标错位（"点不到"）。
        -->
        <div class="flex flex-row items-center gap-2">
          <DatePicker
            value={value.date}
            onValueChange={onOnceDateChange}
            placeholder="选择日期"
            placement="topLeft"
            class="min-w-0 flex-1"
            portalProps={{ disabled: true }}
            contentClass="z-[80]"
            fixedWeeks
          />
          <TimePicker
            bind:hour={value.hour}
            bind:minute={value.minute}
            class="w-32 shrink-0"
          />
        </div>
      {:else if isInterval}
        <!--
          `type="single"` 是必填判别符：
            · bits-ui / shadcn-svelte 新版 `Select.Root` 的 props 是
              `type='single' → value?: string, onValueChange: (v: string) => void` 与
              `type='multiple' → value?: string[], onValueChange: (v: string[]) => void`
              的判别联合；
            · 不写 `type` 时 TS 会落到 multiple 分支，导致 `value: string` 与
              `(v: string) => void` 双双被拒。
        -->
        <Select.Root
          type="single"
          value={intervalSelectValue}
          onValueChange={onIntervalChange}
        >
          <Select.Trigger class="w-full" aria-label="间隔小时数">
            <span data-slot="select-value">
              {#if INTERVAL_HOURS_ALLOWED.includes(value.intervalHours)}
                {formatInterval(value.intervalHours)}
              {:else}
                <span class="text-muted-foreground">请选择间隔</span>
              {/if}
            </span>
          </Select.Trigger>
          <!--
            与 Dialog 叠加的处理 —— 同 ScheduleKindTrigger / ValidityPopover：
              · portalProps disabled：避免 Dialog 的 focus trap 视其为 "dialog 外"
              · z-[80]：盖过 DialogContent 的 z-50
              · side="top" —— 向上弹，不遮下方表单 / 底部按钮
          -->
          <Select.Content
            class="z-80"
            side="top"
            portalProps={{ disabled: true }}
          >
            {#each INTERVAL_HOURS_ALLOWED as n (n)}
              <Select.Item value={String(n)} label={formatInterval(n)} />
            {/each}
          </Select.Content>
        </Select.Root>
      {:else}
        <!-- daily / weekly / monthly / yearly：时刻用同一套 TimePicker -->
        <TimePicker
          bind:hour={value.hour}
          bind:minute={value.minute}
          class="w-full"
        />
      {/if}
    </div>

    <!-- 第 3 列：有效期（周期性显示；Grid 第三列始终保留占位） -->
    <div class="min-w-0">
      {#if isPeriodic}
        <ValidityPopover bind:startAt bind:stopAt />
      {/if}
    </div>
  </div>

  <!--
    错误区固定占两行高度：
      · 第一行 = 调度整体错误（`error`）
      · 第二行 = 有效期错误（`validityError`）
    两个位置始终存在，错误出现 / 消失不会改变下方按钮位置。
  -->
  <div class="min-h-8 text-xs leading-4" aria-live="polite">
    <div class="min-h-4">
      {#if error}
        <p class="text-destructive" role="alert">{error}</p>
      {/if}
    </div>
    <div class="min-h-4">
      {#if validityError}
        <p class="text-destructive" role="alert">{validityError}</p>
      {/if}
    </div>
  </div>
</div>
