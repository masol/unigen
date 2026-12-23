<!-- packages/renderer/src/route/page/settings/croner/croner.svelte -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { ScrollArea } from "$lib/components/ui/scroll-area";
  import { Separator } from "$lib/components/ui/separator";
  import { cronerStore } from "$lib/store/croner/cronerStore.svelte";
  import { dialogStore } from "$lib/store/ui/dialog.svelte";
  import type { CronerEntry } from "@app/main/types";
  import autoAnimate from "@formkit/auto-animate";
  import { IconClock } from "@tabler/icons-svelte";
  import { onMount } from "svelte";
  import CronerCard from "./CronerCard.svelte";
  import CronerEditDialog from "./CronerEditDialog.svelte";
  import CronerEmptyState from "./CronerEmptyState.svelte";
  import CronerHeader from "./CronerHeader.svelte";
  import CronerSearchBar from "./CronerSearchBar.svelte";

  onMount(() => {
    // 每次进入页面拉一次基线 —— 避免其它窗口修改 croner.json 后本窗口滞留旧数据。
    void cronerStore.refresh();
  });

  /**
   * 打开「新建 / 编辑定时任务」对话框。
   *
   *   - entry === null → 新建
   *   - entry 存在     → 编辑该条目
   *
   * IO（cronerStore.create / update / remove）在对话框内部完成；其成功时会
   * 走 `onClose` 关闭并把结果交回；取消（点「取消」/ Esc / backdrop）返回
   * null。这里我们目前不需要使用结果（store 已是真相源），因此可以 `await`
   * 到完成即可 —— 若未来需要埋点 / 转跳 / 刷其它视图，可从此 result 分派。
   */
  async function openEdit(entry: CronerEntry | null) {
    await dialogStore.safeShow(CronerEditDialog, { entry }, { size: "xl6" });
  }
</script>

<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <CronerHeader />

  <div class="min-h-0 flex-1">
    <ScrollArea class="h-full">
      <div class="space-y-8 px-8 py-8 lg:px-12">
        <CronerSearchBar onCreate={() => void openEdit(null)} />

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
