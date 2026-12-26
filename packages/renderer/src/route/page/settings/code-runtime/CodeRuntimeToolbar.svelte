<script lang="ts">
  import * as ToggleGroup from "$lib/components/ui/toggle-group";
  import { IconApps, IconPackage } from "@tabler/icons-svelte";
  import type { CodeRuntimeTab } from "./types";

  let {
    activeTab = "software",
    softwareCount = 0,
    packageCount = 0,
    softwareTaskCount = 0,
    packageTaskCount = 0,
    onTabChange,
  }: {
    activeTab?: CodeRuntimeTab;
    softwareCount?: number;
    packageCount?: number;
    /**
     * 进行中的软件长时任务数（来自 `code-runtime:*` 前缀）。
     * 0 时不渲染角标——避免"一直显示 0"这种无信息量的视觉噪音。
     */
    softwareTaskCount?: number;
    /**
     * 进行中的包长时任务数（来自 `packages:*` 前缀）。
     * 同上：0 时不渲染。
     */
    packageTaskCount?: number;
    onTabChange?: (tab: CodeRuntimeTab) => void;
  } = $props();

  /**
   * 角标文案格式化：`<=0` / 非法值返回 `null`，`>99` 收敛为 `"99+"`。
   *
   * 与设置侧栏 `setting.svelte::formatBadge` 保持完全一致的规则
   * （`Math.trunc` 后的有限正整数，硬上限 `99`），避免两处角标出现
   * `100` vs. `99+` 的错位；如果日后再出现第三处角标，应把该函数上提
   * 到 `longTask.svelte.ts` 统一导出，而非继续各自复制。
   */
  function formatBadge(n: number): string | null {
    if (!Number.isFinite(n) || n <= 0) return null;
    return n > 99 ? "99+" : String(n);
  }

  const softwareBadge = $derived(formatBadge(softwareTaskCount));
  const packageBadge = $derived(formatBadge(packageTaskCount));

  function handleValueChange(value: string | string[]) {
    const v = Array.isArray(value) ? value[0] : value;
    onTabChange?.(v === "packages" ? "packages" : "software");
  }
</script>

<div
  class="flex flex-wrap items-center justify-between gap-3 text-xs text-muted-foreground"
>
  <span class="inline-flex items-center gap-1.5">
    {#if activeTab === "software"}
      <IconApps size={14} stroke={1.5} />
      共 {softwareCount} 个软件
    {:else}
      <IconPackage size={14} stroke={1.5} />
      共 {packageCount} 个包
    {/if}
  </span>

  <ToggleGroup.Root
    type="single"
    value={activeTab}
    onValueChange={handleValueChange}
    class="shrink-0 self-start rounded-xl lg:self-auto"
    aria-label="切换软件或包"
  >
    <ToggleGroup.Item
      value="software"
      class="gap-1.5 rounded-lg px-3 text-xs"
      aria-label={softwareBadge
        ? `查看软件（${softwareBadge} 个任务进行中）`
        : "查看软件"}
    >
      <IconApps size={14} stroke={1.5} />
      <span>软件</span>
      {#if softwareBadge}
        <!--
          视觉样式与设置侧栏（`setting.svelte`）里子项角标完全一致：
          主色 pill + 10px 紧凑字号 + tabular-nums，保证"任务进行中"
          这层信息在跨页面中被识别为同一套 UI 语言。
          aria-hidden：父 ToggleGroup.Item 已有完整 aria-label（含数量），
          子元素不再单独暴露，避免读屏器重复朗读。
        -->
        <span
          class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-primary-foreground tabular-nums"
          title={`${softwareBadge} 个软件任务进行中`}
          aria-hidden="true"
        >
          {softwareBadge}
        </span>
      {/if}
    </ToggleGroup.Item>
    <ToggleGroup.Item
      value="packages"
      class="gap-1.5 rounded-lg px-3 text-xs"
      aria-label={packageBadge
        ? `查看包（${packageBadge} 个任务进行中）`
        : "查看包"}
    >
      <IconPackage size={14} stroke={1.5} />
      <span>包</span>
      {#if packageBadge}
        <span
          class="flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-none text-primary-foreground tabular-nums"
          title={`${packageBadge} 个包任务进行中`}
          aria-hidden="true"
        >
          {packageBadge}
        </span>
      {/if}
    </ToggleGroup.Item>
  </ToggleGroup.Root>
</div>
