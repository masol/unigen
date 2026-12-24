<!-- packages/renderer/src/route/page/settings/croner/ValidityPopover.svelte -->
<!--
  有效期选择：Popover 触发器 + 内嵌两个日历（第一个=生效，第二个=过期）。

  - 空字符串表示「立即生效」或「永不过期」；
  - 具体时间戳转换（YYYY-MM-DD → epoch ms）由调用方（CronerEditDialog 的
    validate / submit）完成，本组件只维护字符串日期；
  - 不再使用「Popover 里再放 DatePicker」的二次弹层：直接在同一 Popover
    内渲染两个 Calendar，既符合直觉，也彻底规避嵌套 Popover 的 z-index /
    focus trap 问题；
  - 两个日历各自带「清除」按钮（始终占位、invisible 切换），因此可以
    单独表达「立即生效 → 过期」或「生效 → 不过期」。
-->
<script lang="ts">
  import { Calendar } from "$lib/components/ui/calendar";
  import * as Popover from "$lib/components/ui/popover";
  import { formatDate } from "$lib/store/croner/cronerSchedule";
  import { CalendarDate } from "@internationalized/date";
  import { IconChevronDown } from "@tabler/icons-svelte";

  let {
    startAt = $bindable(""),
    stopAt = $bindable(""),
  }: {
    /** `YYYY-MM-DD` 或 `""`（表示立即生效）。 */
    startAt: string;
    /** `YYYY-MM-DD` 或 `""`（表示不过期）。 */
    stopAt: string;
  } = $props();

  const TRIGGER_CLASS =
    "bg-input/50 focus-visible:border-ring focus-visible:ring-ring/30 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 aria-invalid:border-destructive dark:aria-invalid:border-destructive/50 h-9 w-full min-w-0 rounded-3xl border border-transparent px-3 text-sm font-medium transition-[color,box-shadow,background-color] focus-visible:ring-3 outline-none disabled:cursor-not-allowed disabled:opacity-50 flex items-center justify-between gap-1.5 whitespace-nowrap";

  function toCalendarDate(date: string): CalendarDate | undefined {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
    const [y, m, d] = date.split("-").map((s) => Number(s));
    const probe = new Date(y, m - 1, d);
    if (Number.isNaN(probe.getTime())) return undefined;
    if (
      probe.getFullYear() !== y ||
      probe.getMonth() !== m - 1 ||
      probe.getDate() !== d
    ) {
      return undefined;
    }
    return new CalendarDate(y, m, d);
  }

  function dateValueToString(v: unknown): string {
    if (Array.isArray(v)) {
      return v.length > 0 ? dateValueToString(v[0]) : "";
    }
    if (!v || typeof v !== "object") return "";
    if ("year" in v && "month" in v && "day" in v) {
      const dv = v as { year: number; month: number; day: number };
      const d = new Date(dv.year, dv.month - 1, dv.day);
      return Number.isNaN(d.getTime()) ? "" : formatDate(d);
    }
    return "";
  }

  const startCalendarValue = $derived(toCalendarDate(startAt));
  const stopCalendarValue = $derived(toCalendarDate(stopAt));

  const summary = $derived.by(() => {
    if (!startAt && !stopAt) return "立即生效 → 永不过期";
    if (startAt && !stopAt) return `${startAt} → 永不过期`;
    if (!startAt && stopAt) return `立即生效 → ${stopAt}`;
    return `${startAt} → ${stopAt}`;
  });
</script>

<Popover.Root>
  <Popover.Trigger class={TRIGGER_CLASS} aria-label="有效期">
    <span class="truncate">{summary}</span>
    <IconChevronDown
      size={14}
      stroke={1.5}
      class="shrink-0 text-muted-foreground"
    />
  </Popover.Trigger>

  <Popover.Content
    side="top"
    align="end"
    portalProps={{ disabled: true }}
    class="z-80 w-auto max-w-[calc(100vw-2rem)] gap-3 rounded-2xl p-3"
  >
    <p class="max-w-md text-xs leading-5 text-muted-foreground">
      第一个为生效日期（留空 = 立即生效），第二个为过期日期（留空 =
      永不过期）。
    </p>

    <div class="grid gap-3 sm:grid-cols-2">
      <div class="min-w-0 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] font-medium text-muted-foreground">
            生效日期
          </div>
          <button
            type="button"
            class="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            class:invisible={!startAt}
            onclick={() => (startAt = "")}
            aria-label="清除生效日期"
            title="清除生效日期（立即生效）"
          >
            清除
          </button>
        </div>

        <Calendar
          type="single"
          value={startCalendarValue}
          onValueChange={(v) => {
            startAt = dateValueToString(v);
          }}
          numberOfMonths={1}
          fixedWeeks
          locale="zh-CN"
        />
      </div>

      <div class="min-w-0 space-y-1.5">
        <div class="flex items-center justify-between gap-2">
          <div class="text-[11px] font-medium text-muted-foreground">
            过期日期
          </div>
          <button
            type="button"
            class="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
            class:invisible={!stopAt}
            onclick={() => (stopAt = "")}
            aria-label="清除过期日期"
            title="清除过期日期（永不过期）"
          >
            清除
          </button>
        </div>

        <Calendar
          type="single"
          value={stopCalendarValue}
          onValueChange={(v) => {
            stopAt = dateValueToString(v);
          }}
          numberOfMonths={1}
          fixedWeeks
          locale="zh-CN"
        />
      </div>
    </div>
  </Popover.Content>
</Popover.Root>
