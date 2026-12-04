<!-- packages/renderer/src/route/page/settings/project-type/InstalledTab.svelte -->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { PinyinFuseSearch } from "$lib/utils/fuse";
  import autoAnimate from "@formkit/auto-animate";
  import { IconFolderOpen, IconRefresh } from "@tabler/icons-svelte";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import ProjectTypeGrid from "./ProjectTypeGrid.svelte";
  import {
    exportProjectTypeToZip,
    fetchInstalledProjectTypes,
    openInstallDirectory,
    uninstallProjectType,
  } from "./service";
  import type { ProjectType } from "./types";

  type Props = { query: string; refreshKey?: number };
  let { query, refreshKey = 0 }: Props = $props();

  let isLoading = $state(true);
  let installed = $state<ProjectType[]>([]);
  let deletingId = $state<string | null>(null);
  let exportingId = $state<string | null>(null);
  let openingDir = $state(false);

  const searcher = $derived(
    new PinyinFuseSearch(
      installed.map((t) => ({ id: t.id, text: `${t.name} ${t.description}` })),
    ),
  );

  const trimmed = $derived(query.trim());
  const filtered = $derived.by<ProjectType[]>(() => {
    if (!trimmed) return installed;
    const ids = new Set(searcher.search(trimmed) as Array<string | number>);
    return installed.filter((t) => ids.has(t.id));
  });

  async function load(bForce?: boolean) {
    isLoading = true;
    try {
      installed = await fetchInstalledProjectTypes(bForce);
    } catch {
      installed = [];
    } finally {
      isLoading = false;
    }
  }

  async function handleUninstall(target: ProjectType) {
    const confirmed = await confirmStore.request({
      title: "卸载项目类型？",
      message: `将从本机移除「${target.name}」。已用该类型创建的项目不受影响。`,
    });
    if (!confirmed) return;

    deletingId = target.id;
    try {
      const restored = await uninstallProjectType(target.id);
      if (!restored) return;
      installed = installed.filter((t) => t.id !== target.id);

      if (restored.length > 0) {
        // eslint-disable-next-line svelte/prefer-svelte-reactivity
        const byId = new Map(installed.map((t) => [t.id, t]));
        for (const type of restored) {
          byId.set(type.id, type);
        }
        installed = [...byId.values()];

        const restoredLabel = restored.map((type) => type.name).join("、");
        toast.warning(`已卸载「${target.name}」的自定义版本`, {
          description: `内置项目类型「${restoredLabel}」已恢复显示。`,
        });
      } else {
        toast.success(`已卸载「${target.name}」`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      deletingId = null;
    }
  }

  async function handleExport(target: ProjectType) {
    if (exportingId || deletingId) return;

    exportingId = target.id;
    try {
      const result = await exportProjectTypeToZip(target.id, target.name);
      if (result.success && result.filePath) {
        toast.success(`已导出「${target.name}」`, {
          description: result.filePath,
        });
      }
      // 用户在保存对话框中取消：无需提示。
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      exportingId = null;
    }
  }

  async function openDir() {
    openingDir = true;
    try {
      await openInstallDirectory();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      openingDir = false;
    }
  }

  onMount(() => {
    void load();
  });

  // svelte-ignore state_referenced_locally
  let lastRefreshKey = refreshKey;
  $effect(() => {
    if (refreshKey !== lastRefreshKey) {
      lastRefreshKey = refreshKey;
      void load(true);
    }
  });
</script>

<div class="flex h-full flex-col gap-4">
  <div class="flex shrink-0 items-center justify-between gap-2">
    <p class="text-xs text-muted-foreground">
      {#if isLoading}加载中…{:else}共 {filtered.length} 个项目类型{/if}
    </p>
    <div class="flex items-center gap-1">
      <Button
        variant="ghost"
        size="sm"
        class="gap-1.5 rounded-lg text-muted-foreground"
        onclick={openDir}
        disabled={openingDir}
      >
        <IconFolderOpen class="size-4" /> 打开类型目录
      </Button>
      <Button
        variant="ghost"
        size="sm"
        class="gap-1.5 rounded-lg text-muted-foreground"
        onclick={() => load(true)}
        disabled={isLoading}
      >
        <IconRefresh class="size-4 {isLoading ? 'animate-spin' : ''}" /> 刷新
      </Button>
    </div>
  </div>

  <div use:autoAnimate class="min-h-0 flex-1 overflow-y-auto pr-1">
    <ProjectTypeGrid
      {isLoading}
      items={filtered}
      hasQuery={trimmed.length > 0}
      {deletingId}
      {exportingId}
      onUninstall={handleUninstall}
      onExport={handleExport}
    >
      {#snippet emptyAction()}
        {#if !trimmed}
          <Button
            variant="outline"
            size="sm"
            class="gap-1.5 rounded-lg"
            onclick={openDir}
          >
            <IconFolderOpen class="size-4" /> 打开类型目录
          </Button>
        {/if}
      {/snippet}
    </ProjectTypeGrid>
  </div>
</div>
