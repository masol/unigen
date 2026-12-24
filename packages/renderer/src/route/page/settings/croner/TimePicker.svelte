<!-- packages/renderer/src/route/page/settings/croner/TimePicker.svelte -->
<!--
  定时任务的时刻选择器（12 小时制 + 上午/下午 + 向上弹出）。

  为什么不用原生 <input type="time">：
    - 弹层方向由浏览器 / OS 控制（往往向下弹出，容易遮住下方按钮），无法显式
      改成向上；
    - AM/PM 文案随系统 locale 漂移（英文是 "AM/PM"，有些 locale 是 "a.m./p.m."），
      不能统一成中文「上午 / 下午」。

  本组件用 Popover（side="top"）+ 上午/下午 toggle + 小时/分钟 grid 自建：
    - 视觉与同排的 ScheduleKindTrigger / ValidityPopover / DatePicker 触发器
      一致（pill 造型 + border/ring 强调态 + 24h 转 12h 显示）；
    - 方向显式 `side="top"`；
    - 与 Dialog 叠加沿用同一套处理：portalProps disabled + z-80。

  接口（bind 双向）：
    - `hour`   : 0-23（内部换算成 12 小时制显示；写回时还原 24 小时制）
    - `minute` : 0-59
    - `class`  : 附加到触发器的 class（调用方用它控制宽度 w-32 / w-full 等）；
                 注意：`className` 内部通过 `cn` 合并，不会覆盖默认样式。

  分钟用的是「60 个按钮」而非「5 分钟步长」—— 保留原生 `<input type="time">`
  的「精确到分钟」语义，避免功能退化。
-->
<script lang="ts">
  import * as Popover from "$lib/components/ui/popover";
  import { cn } from "$lib/utils";
  import { IconChevronDown } from "@tabler/icons-svelte";

  let {
    hour = $bindable(),
    minute = $bindable(),
    class: className = "",
  }: {
    hour: number;
    minute: number;
    class?: string;
  } = $props();

  let open = $state(false);

  /** Normalize to 0-23；负值 / >23 兜底。 */
  const normalizedHour = $derived(((hour % 24) + 24) % 24);

  /** 0-11 上午；12-23 下午（正午 12:xx 属于下午）。 */
  const isPm = $derived(normalizedHour >= 12);

  /** 12 小时制的「小时」显示值：0 → 12、13 → 1、…… */
  const hour12 = $derived.by(() => {
    const h = normalizedHour % 12;
    return h === 0 ? 12 : h;
  });

  const pad = (n: number) => String(n).padStart(2, "0");

  const display = $derived(
    `${isPm ? "下午" : "上午"} ${pad(hour12)}:${pad(minute)}`,
  );

  /**
   * 从小时 grid 选择（1-12）。
   * 用当前的上午/下午来解算 24 小时制：
   *   - 上午 12 → 00   下午 12 → 12
   *   - 上午 h  → h    下午 h  → h + 12
   * 这样用户回点 1-11 时，当前的「上午/下午」状态不会被无谓地重置。
   */
  function setHour12(h: number): void {
    if (h < 1 || h > 12) return;
    let h24: number;
    if (h === 12) {
      h24 = isPm ? 12 : 0;
    } else {
      h24 = isPm ? h + 12 : h;
    }
    hour = h24;
  }

  /**
   * 上午 / 下午 toggle：保持 12 小时制显示值不变，转换 24 小时制底值。
   *
   *   - 当前 12 上午 (00)  → 下午 (12)
   *   - 当前 12 下午 (12)  → 上午 (00)
   *   - 当前 h 上午        → 下午 (h + 12)
   *   - 当前 h 下午        → 上午 (h)
   */
  function setPeriod(p: "am" | "pm"): void {
    const targetIsPm = p === "pm";
    if (targetIsPm === isPm) return;
    hour = targetIsPm
      ? hour12 === 12
        ? 12
        : hour12 + 12
      : hour12 === 12
        ? 0
        : hour12;
  }

  function setMinute(m: number): void {
    if (m < 0 || m > 59) return;
    minute = m;
  }

  function chipClass(active: boolean): string {
    return cn(
      "flex h-8 items-center justify-center rounded-lg border px-1 text-xs font-medium tabular-nums transition-colors",
      active
        ? "border-primary bg-primary text-primary-foreground"
        : "border-border/50 bg-background text-muted-foreground hover:bg-muted",
    );
  }

  /** 与同排 pill 触发器（ScheduleKindTrigger / ValidityPopover）一致。 */
  const TRIGGER_CLASS =
    "bg-input/50 focus-visible:border-ring focus-visible:ring-ring/30 h-9 min-w-0 rounded-3xl border border-transparent px-3 text-sm font-medium transition-[color,box-shadow,background-color] focus-visible:ring-3 outline-none flex items-center justify-between gap-1.5 whitespace-nowrap";
</script>

<Popover.Root bind:open>
  <Popover.Trigger class={cn(TRIGGER_CLASS, className)} aria-label="执行时刻">
    <span class="truncate" data-slot="time-picker-value">{display}</span>
    <IconChevronDown
      size={14}
      stroke={1.5}
      class="shrink-0 text-muted-foreground"
    />
  </Popover.Trigger>

  <!--
    与 Dialog / DatePicker / ValidityPopover 同一套处理：
      · portalProps disabled：避免 Dialog 的 focus trap 把 popover 判为
        "dialog 外"，也避免跟其它浮层抢 portal 归属；
      · z-80：盖过 DialogContent 的 z-50；
      · side="top"：**向上弹出** —— 与同排其它浮层一致，不遮表单下方内容 / 底部按钮。
  -->
  <Popover.Content
    side="top"
    align="start"
    portalProps={{ disabled: true }}
    class="z-80 w-80 p-3"
  >
    <!-- 上午 / 下午 -->
    <div
      class="mb-3 grid grid-cols-2 gap-1"
      role="group"
      aria-label="上午 / 下午"
    >
      <button
        type="button"
        class={chipClass(!isPm)}
        onclick={() => setPeriod("am")}
        aria-pressed={!isPm}
      >
        上午
      </button>
      <button
        type="button"
        class={chipClass(isPm)}
        onclick={() => setPeriod("pm")}
        aria-pressed={isPm}
      >
        下午
      </button>
    </div>

    <!-- 小时 (1-12) -->
    <div class="mb-3 space-y-1.5">
      <p class="text-xs text-muted-foreground">小时</p>
      <div class="grid grid-cols-6 gap-1" role="group" aria-label="小时">
        {#each Array.from({ length: 12 }, (_, i) => i + 1) as h (h)}
          <button
            type="button"
            class={chipClass(h === hour12)}
            onclick={() => setHour12(h)}
            aria-pressed={h === hour12}
          >
            {h}
          </button>
        {/each}
      </div>
    </div>

    <!-- 分钟 (00-59) -->
    <div class="space-y-1.5">
      <p class="text-xs text-muted-foreground">分钟</p>
      <div class="grid grid-cols-10 gap-1" role="group" aria-label="分钟">
        {#each Array.from({ length: 60 }, (_, i) => i) as m (m)}
          <button
            type="button"
            class={chipClass(m === minute)}
            onclick={() => setMinute(m)}
            aria-pressed={m === minute}
          >
            {pad(m)}
          </button>
        {/each}
      </div>
    </div>
  </Popover.Content>
</Popover.Root>
