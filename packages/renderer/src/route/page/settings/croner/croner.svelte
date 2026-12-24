<!-- packages/renderer/src/route/page/settings/croner/croner.svelte -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Separator } from "$lib/components/ui/separator";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { dialogStore } from "$lib/store/ui/dialog.svelte";
  import { evtbus } from "$lib/utils/evtbus";
  import type { CronerEntry } from "@app/main/types";
  import autoAnimate from "@formkit/auto-animate";
  import { IconClock } from "@tabler/icons-svelte";
  import { onDestroy, onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import CronerCard from "./CronerCard.svelte";
  import CronerEditDialog from "./CronerEditDialog.svelte";
  import CronerEmptyState from "./CronerEmptyState.svelte";
  import CronerHeader from "./CronerHeader.svelte";
  import CronerSearchBar from "./CronerSearchBar.svelte";

  /**
   * 主进程 croner 条目变化的订阅处理函数 —— 只在页面打开时监听，
   * 收到后主动调用 cronerStore.refresh() 全量拉取最新快照。
   *
   * 之所以做成"事件 → 全量 refresh"而非"事件携带 data → 增量 patch"：
   *   - 事件只是轻量信号（CRUD / 自动停用 / once 触发后停用 都会发出），
   *     服务端并没有义务在事件里带完整条目；
   *   - renderer 与 main 已存在一次 RPC 往返，多一次 list() 只是很小的成本；
   *   - 避免事件与 RPC 返回的结果乱序导致内存状态分裂。
   *
   * 参考上一轮：mutationVersion / refreshSeq 会在并发 refresh 时丢弃过期结果，
   * 这里直接调即可。
   */
  function handleCronerChanged(): void {
    void cronerStore.refresh();
  }

  onMount(() => {
    void cronerStore.refresh();
    evtbus.on("croner:changed", handleCronerChanged);
  });

  onDestroy(() => {
    evtbus.off("croner:changed", handleCronerChanged);
  });

  /**
   * 打开「新建 / 编辑定时任务」对话框。
   *    - entry === null → 新建
   *    - entry 存在     → 编辑该条目
   */
  async function openEdit(entry: CronerEntry | null) {
    await dialogStore.safeShow(CronerEditDialog, { entry }, { size: "xl6" });
  }

  /**
   * 删除条目：先 confirmStore.request 二次确认（title / message / destructive），
   * 用户确认（`ok === true`）再调 cronerStore.remove 落到主进程。
   *
   * 文案里带上条目名（空则「未命名」），方便用户在多个任务里确认目标。
   */
  async function handleDelete(entry: CronerEntry): Promise<void> {
    const displayName = entry.name?.trim() || "未命名";
    const ok = await confirmStore.request({
      title: "确认删除",
      message: `确定要删除定时任务「${displayName}」吗？删除后不可恢复。`,
      destructive: true,
      confirmLabel: "删除",
      cancelLabel: "取消",
    });
    if (!ok) return;

    try {
      const removed = await cronerStore.remove(entry.id);
      if (removed) {
        // toast.success("定时任务已删除");
      } else {
        toast.warning("定时任务已不存在（可能被其他窗口删除）");
      }
    } catch (err) {
      toast.error(
        `删除失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <CronerHeader onCreate={() => void openEdit(null)} />

  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-8 px-8 py-8 lg:px-12">
        <CronerSearchBar />

        <Separator />

        <!--
          展示态：
            1. 首次加载中（loading 且从未成功加载过）→ Skeleton
            2. 加载失败（loaded=false 且 !loading）→ 提示 + 重试
            3. 有匹配项 → 列表（autoAnimate）
            4. 过滤后无匹配 → CronerEmptyState
            5. 真的空 → 引导新建
        -->
        {#if cronerStore.loading && !cronerStore.loaded}
          <div class="space-y-3">
            {#each [1, 2, 3] as i (i)}
              <div
                class="h-22 rounded-xl border border-border/40 bg-muted/30"
              ></div>
            {/each}
          </div>
        {:else if !cronerStore.loaded}
          <div
            class="flex animate-fade-in flex-col items-center justify-center space-y-4 py-24"
          >
            <p class="text-sm text-muted-foreground">加载失败，请稍后重试</p>
            <Button
              variant="outline"
              class="gap-2 rounded-xl"
              onclick={() => void cronerStore.refresh()}
              type="button"
            >
              重试
            </Button>
          </div>
        {:else if cronerStore.filtered.length > 0}
          <div class="space-y-6" use:autoAnimate>
            {#each cronerStore.filtered as entry (entry.id)}
              <CronerCard
                {entry}
                onEdit={() => void openEdit(entry)}
                onAgentDirCommit={(dir) =>
                  void cronerStore.setAgentDir(entry.id, dir)}
                onPickProject={() => void cronerStore.pickProject(entry.id)}
                onToggleEnabled={() => void cronerStore.toggleEnabled(entry.id)}
                onDelete={() => void handleDelete(entry)}
              />
            {/each}
          </div>
        {:else if cronerStore.isFiltering}
          <CronerEmptyState onAction={() => cronerStore.clearFilters()} />
        {:else}
          <!-- 真的空：没有任何条目 -->
          <div
            class="flex animate-fade-in flex-col items-center justify-center space-y-6 py-24"
          >
            <div
              class="flex size-16 items-center justify-center rounded-2xl bg-muted"
            >
              <IconClock size={24} stroke={1.5} class="text-muted-foreground" />
            </div>
            <div class="space-y-2 text-center">
              <h3 class="text-lg font-medium">暂无定时任务</h3>
              <p class="text-sm text-muted-foreground">
                点击「新建」创建第一个定时任务，让指定项目按节奏自动收到消息。
              </p>
            </div>
          </div>
        {/if}

        <div class="h-8"></div>
      </div>
    </ScrollArea>
  </div>
</div>
