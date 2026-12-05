<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { PinyinFuseSearch } from "$lib/utils/fuse";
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
  import type { clientProjectType, ScopeFilter } from "./types";

  type Props = {
    /** 与 ProjectTypeManager 双向绑定，用于父级统计「内置 / 我的」个数。 */
    installed?: clientProjectType[];
    query: string;
    scope?: ScopeFilter;
    refreshKey?: number;
  };
  let {
    installed = $bindable<clientProjectType[]>([]),
    query,
    scope = "all",
    refreshKey = 0,
  }: Props = $props();

  let isLoading = $state(true);
  let deletingId = $state<string | null>(null);
  let exportingId = $state<string | null>(null);
  let openingDir = $state(false);

  const searcher = $derived(
    new PinyinFuseSearch(
      installed.map((t) => ({ id: t.id, text: `${t.name} ${t.description}` })),
    ),
  );

  const trimmed = $derived(query.trim());
  const filtered = $derived.by<clientProjectType[]>(() => {
    let items = installed;
    if (scope === "builtin") items = items.filter((t) => t.system);
    else if (scope === "user") items = items.filter((t) => !t.system);

    if (!trimmed) return items;
    const ids = new Set(searcher.search(trimmed) as Array<string | number>);
    return items.filter((t) => ids.has(t.id));
  });

  const emptyTitle = $derived.by(() => {
    if (trimmed) {
      if (scope === "builtin") return "没有匹配的内置项目类型";
      if (scope === "user") return "没有匹配的我的项目类型";
      return "没有匹配的项目类型";
    }
    if (scope === "builtin") return "暂无内置项目类型";
    if (scope === "user") return "还没有添加我的项目类型";
    return "尚未安装任何项目类型";
  });

  const emptyDescription = $derived.by(() => {
    if (trimmed) return "换个关键词试试。";
    if (scope === "builtin") return "内置项目类型随应用提供。";
    if (scope === "user")
      return "把项目类型 zip 放入插件目录，或点击上方「安装项目类型」导入。";
    return "在「在线获取」中浏览安装，或把插件放入插件目录后点击刷新。";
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

  async function handleUninstall(target: clientProjectType) {
    const isBuiltin = target.system === true;
    const confirmed = await confirmStore.request({
      title: "卸载项目类型？",
      message: isBuiltin
        ? `将从本机移除内置类型「${target.name}」——它由应用提供，删除后可通过重新安装应用或从在线获取恢复。已用该类型创建的项目不受影响。`
        : `将从本机移除「${target.name}」。已用该类型创建的项目不受影响。`,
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

  async function handleExport(target: clientProjectType) {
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

  <div class="min-h-0 flex-1 overflow-y-auto pr-1">
    <ProjectTypeGrid
      {isLoading}
      items={filtered}
      {emptyTitle}
      {emptyDescription}
      {deletingId}
      {exportingId}
      onUninstall={handleUninstall}
      onExport={handleExport}
    >
      {#snippet emptyAction()}
        {#if !trimmed && scope !== "builtin"}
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
