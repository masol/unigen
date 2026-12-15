<script lang="ts">
  import {
    Popover,
    PopoverContent,
    PopoverTrigger,
  } from "$lib/components/ui/popover";
  import { safeApi } from "$lib/utils/api";
  import evtbus from "$lib/utils/evtbus";
  import type { IndexStatusSnapshot } from "@app/main/types";
  import { IconDatabase, IconRefresh } from "@tabler/icons-svelte";
  import { onMount } from "svelte";

  type IndexActivity = IndexStatusSnapshot["activities"][number];
  type Phase = IndexActivity["phase"];

  const PHASE_LABEL: Record<Phase, string> = {
    scheduling: "调度中",
    rebuilding: "重建中",
    optimizing: "优化中",
  };

  const PHASE_PRIORITY: Record<Phase, number> = {
    rebuilding: 0,
    scheduling: 1,
    optimizing: 2,
  };

  let snapshot = $state<IndexStatusSnapshot>({
    activities: [],
    updatedAt: Date.now(),
  });
  let open = $state(false);
  let showOptimizing = $state(false);
  let optimizeTimer: ReturnType<typeof setTimeout> | undefined;

  const hasImmediate = $derived(
    snapshot.activities.some(
      (a) => a.phase === "rebuilding" || a.phase === "scheduling",
    ),
  );

  const hasOptimizing = $derived(
    snapshot.activities.some((a) => a.phase === "optimizing"),
  );

  const isActive = $derived(hasImmediate || (hasOptimizing && showOptimizing));
  const visibleActivities = $derived(isActive ? snapshot.activities : []);

  const sortedActivities = $derived.by(() =>
    [...visibleActivities].sort(
      (a, b) => PHASE_PRIORITY[a.phase] - PHASE_PRIORITY[b.phase],
    ),
  );

  const summaryTitle = $derived.by(() => {
    if (sortedActivities.length === 0) return "索引就绪";

    const lines = sortedActivities.map((activity) => {
      const progress =
        activity.progress !== undefined ? ` ${activity.progress}%` : "";
      const detail = activity.detail ? `\n${activity.detail}` : "";
      return `${PHASE_LABEL[activity.phase]}：${activity.message}${progress}${detail}`;
    });

    return `索引更新中\n${lines.join("\n")}`;
  });

  function clearOptimizeTimer(): void {
    if (optimizeTimer === undefined) return;
    clearTimeout(optimizeTimer);
    optimizeTimer = undefined;
  }

  function applySnapshot(next: IndexStatusSnapshot): void {
    snapshot = next;

    const hasImmediateNow = next.activities.some(
      (a) => a.phase === "rebuilding" || a.phase === "scheduling",
    );
    const hasOptimizingNow = next.activities.some(
      (a) => a.phase === "optimizing",
    );

    if (hasImmediateNow || !hasOptimizingNow) {
      clearOptimizeTimer();
      showOptimizing = false;
      return;
    }

    // 仅 optimizing：延迟 300ms 才展示，避免小块删除导致状态栏频繁闪动。
    if (showOptimizing || optimizeTimer !== undefined) return;

    optimizeTimer = setTimeout(() => {
      optimizeTimer = undefined;
      showOptimizing = true;
    }, 300);
  }

  onMount(() => {
    safeApi()
      .system.idxStatus()
      .then((snap) => {
        if (snap) {
          applySnapshot(snap);
        }
      });
    evtbus.on("search:index-status", applySnapshot);
    return () => {
      evtbus.off("search:index-status", applySnapshot);
      clearOptimizeTimer();
    };
  });
</script>

<Popover bind:open>
  <PopoverTrigger>
    {#snippet child({ props })}
      <button
        {...props}
        type="button"
        title={summaryTitle}
        aria-label={isActive ? "索引更新中，点击查看详情" : "索引就绪"}
        class="flex items-center justify-center rounded-md p-0.5 text-muted-foreground/60 transition-colors duration-200 hover:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        {#if isActive}
          <IconRefresh
            size={14}
            stroke={1.5}
            class="animate-spin animation-duration-[3s] motion-reduce:animate-none"
          />
        {:else}
          <IconDatabase size={14} stroke={1.5} />
        {/if}
      </button>
    {/snippet}
  </PopoverTrigger>

  <PopoverContent
    align="start"
    side="top"
    sideOffset={8}
    class="w-80 overflow-hidden p-0"
  >
    <div class="border-b border-border/50 px-3 py-2">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs font-medium text-foreground">索引状态</span>
        <span class="text-[11px] text-muted-foreground">
          {isActive ? "更新中" : "就绪"}
        </span>
      </div>
    </div>

    {#if sortedActivities.length === 0}
      <div class="px-3 py-4 text-xs text-muted-foreground">索引已就绪。</div>
    {:else}
      <div class="max-h-64 overflow-y-auto p-2">
        {#each sortedActivities as activity, i (i)}
          <div class="rounded-lg px-2 py-1.5">
            <div class="flex items-start gap-2">
              <span
                aria-hidden="true"
                class="mt-1.5 size-1.5 shrink-0 rounded-full bg-muted-foreground/40"
              ></span>

              <div class="min-w-0 flex-1">
                <div class="flex items-baseline gap-1.5 text-xs">
                  <span class="shrink-0 font-medium text-foreground">
                    {PHASE_LABEL[activity.phase]}
                  </span>
                  <span class="shrink-0 text-muted-foreground">·</span>
                  <span
                    class="min-w-0 truncate text-foreground"
                    title={activity.message}
                  >
                    {activity.message}
                  </span>
                  {#if activity.progress !== undefined}
                    <span
                      class="ml-auto shrink-0 tabular-nums text-muted-foreground"
                    >
                      {activity.progress}%
                    </span>
                  {/if}
                </div>

                {#if activity.detail}
                  <p
                    class="mt-0.5 text-[11px] leading-snug text-muted-foreground"
                  >
                    {activity.detail}
                  </p>
                {/if}

                {#if activity.progress !== undefined}
                  <div
                    class="mt-1 h-0.5 w-full overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      class="h-full rounded-full bg-muted-foreground/40 transition-[width] duration-300 ease-out"
                      style:width={`${activity.progress}%`}
                    ></div>
                  </div>
                {/if}
              </div>
            </div>
          </div>
        {/each}
      </div>

      <div
        class="border-t border-border/50 px-3 py-1.5 text-[11px] text-muted-foreground"
      >
        后台索引不影响日常使用；检索可能短暂降级。
      </div>
    {/if}
  </PopoverContent>
</Popover>
