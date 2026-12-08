<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { Skeleton } from "$lib/components/ui/skeleton";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { dialogStore } from "$lib/store/ui/dialog.svelte";
  import { safeApi } from "$lib/utils/api";
  import type { SkillSearchItem } from "@app/main/types";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import SkillCard from "./SkillCard.svelte";
  import SkillEmptyState from "./SkillEmptyState.svelte";
  import SkillGrid from "./SkillGrid.svelte";
  import SkillHeader from "./SkillHeader.svelte";
  import SkillMarketGuideDialog from "./SkillMarketGuideDialog.svelte";
  import SkillToolbar from "./SkillToolbar.svelte";
  import { skillStore } from "./skillStore.svelte";

  const totalCount = $derived(skillStore.items.length);
  const visibleCount = $derived(skillStore.filteredItems.length);

  /** 任意单技能刷新中时，刷新全部按钮必须禁用。 */
  const reloadAllDisabled = $derived(skillStore.reloadingIds.length > 0);

  /** 滚动容器（IntersectionObserver 的 root）。 */
  let scrollRoot = $state<HTMLDivElement | null>(null);
  /** 搜索遮罩是否可见（延迟出现，避免快速往返闪烁）。 */
  let overlayVisible = $state(false);

  /**
   * 遮罩延迟必须大于防抖延迟（200ms）。
   * 若小于防抖，任何一次停顿都会先亮起遮罩、再瞬间消失，形成无意义的闪屏；
   * 只有「请求真的慢」时才值得遮挡旧内容。
   */
  const OVERLAY_DELAY_MS = 260;

  onMount(() => {
    void skillStore.load();
  });

  $effect(() => {
    if (!skillStore.searching) {
      overlayVisible = false;
      return;
    }

    const timer = setTimeout(() => {
      overlayVisible = true;
    }, OVERLAY_DELAY_MS);

    return () => clearTimeout(timer);
  });

  async function openExternal(url: string) {
    const result = await safeApi().system.openExternal({ url });
    if (result === null) return;
  }

  /** 本地安装：主进程打开 zip 选择框并完成解压。 */
  async function installLocal() {
    const installed = await skillStore.install();
    if (installed) toast.success("技能安装成功");
  }

  /** 刷新单个内置技能。 */
  async function handleReload(skill: SkillSearchItem, path: string) {
    if (await skillStore.reloadSkill(skill.id, path)) {
      toast.success(`技能「${skill.name}」已刷新`);
    }
  }

  /** 刷新全部技能。 */
  async function handleReloadAll() {
    if (await skillStore.reloadAllSkills()) {
      toast.success("全部技能已刷新");
    }
  }

  /**
   * 浏览技能市场。
   *
   * 当前主进程不支持直接按 URL 安装，因此这里只打开市场指引；
   * 用户下载技能包后，再回到本页使用「本地安装」完成安装。
   */
  async function browseMarket() {
    await dialogStore.safeShow(
      SkillMarketGuideDialog,
      {
        onOpen: (url: string) => void openExternal(url),
      },
      { size: "xl6" },
    );
  }

  async function openDirectory() {
    await skillStore.openDirectory();
  }

  async function handleRemove(skill: SkillSearchItem) {
    if (!skill.userSkill) return;

    const confirmed = await confirmStore.request({
      title: "卸载技能",
      message: `卸载「${skill.name}」后无法恢复，且 Agent 将立即失去该技能能力。确定继续吗？`,
      variant: "question",
    });

    if (!confirmed) return;

    if (await skillStore.remove(skill.id)) {
      toast.success("技能已卸载");
    }
  }

  async function handleExport(skill: SkillSearchItem) {
    if (await skillStore.exportSkill(skill.id)) {
      toast.success("技能已导出");
    }
  }
</script>

<!--
  设置页三层骨架：
  1. 固定 Header（shrink-0 + border-b）
  2. 可滚动 Body（flex-1 min-h-0 + overflow-y-auto，充当 IntersectionObserver root）
  3. 尾部 h-8 呼吸空间
-->
<div class="flex h-full w-full flex-col overflow-hidden bg-background">
  <SkillHeader
    installing={skillStore.installing}
    reloadingAll={skillStore.reloadingAll}
    {reloadAllDisabled}
    onInstallLocal={installLocal}
    onBrowseMarket={browseMarket}
    onOpenDirectory={openDirectory}
    onReloadAll={() => void handleReloadAll()}
  />

  <div bind:this={scrollRoot} class="min-h-0 flex-1 overflow-y-auto">
    <div class="space-y-8 px-8 py-8 lg:px-12">
      {#if totalCount > 0}
        <SkillToolbar
          {totalCount}
          {visibleCount}
          complete={!skillStore.canLoadMore}
          bind:query={skillStore.query}
          scope={skillStore.scope}
          onScopeChange={(next) => (skillStore.scope = next)}
          searching={skillStore.searching}
          onSearch={() => skillStore.searchNow()}
        />
      {/if}

      {#if skillStore.error}
        <div
          role="alert"
          class="flex animate-fade-in flex-wrap items-center justify-between gap-3 rounded-xl border border-destructive/20 bg-destructive/5 p-4 text-xs text-destructive"
        >
          <span class="min-w-0 wrap-break-word">{skillStore.error}</span>
          <Button
            variant="outline"
            size="sm"
            class="rounded-xl text-xs"
            onclick={() => void skillStore.load()}
          >
            重试
          </Button>
        </div>
      {/if}

      {#if skillStore.loading && totalCount === 0}
        <div class="grid gap-6 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
          {#each Array(6) as _, index (index)}
            <Skeleton class="h-56 rounded-2xl" />
          {/each}
        </div>
      {:else if totalCount === 0}
        <SkillEmptyState
          variant="empty"
          installing={skillStore.installing}
          onAction={installLocal}
          onOpenMarket={(url) => void openExternal(url)}
        />
      {:else if visibleCount === 0 && !skillStore.canLoadMore}
        <!--
          只有「确实没有更多数据可加载」时才判定为空态。
          否则会在一页之外还有匹配项时错误地宣告「暂无技能」，用户永远滚不到。
        -->
        <SkillEmptyState
          variant={skillStore.query.trim() ? "filtered" : "scope"}
          scope={skillStore.scope}
          onAction={() => skillStore.resetFilters()}
        />
      {:else}
        <SkillGrid
          items={skillStore.filteredItems}
          itemKey={(skill) => skill.id}
          blocking={overlayVisible}
          message="正在检索技能…"
          canLoadMore={skillStore.canLoadMore}
          loadingMore={skillStore.loadingMore}
          totalLoaded={visibleCount}
          {scrollRoot}
          onLoadMore={() => skillStore.loadMore()}
        >
          {#snippet card(skill)}
            <SkillCard
              {skill}
              removing={skillStore.isRemoving(skill.id)}
              exporting={skillStore.isExporting(skill.id)}
              reloading={skillStore.isReloading(skill.id)}
              reloadDisabled={skillStore.reloadingAll}
              onRemove={() => void handleRemove(skill)}
              onExport={() => void handleExport(skill)}
              onReload={(path) => void handleReload(skill, path)}
            />
          {/snippet}
        </SkillGrid>
      {/if}

      <div class="h-8"></div>
    </div>
  </div>
</div>
