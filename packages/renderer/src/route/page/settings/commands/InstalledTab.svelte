<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { commandsStore } from "$lib/store/local/commands.store.svelte";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { FeatureNotSupportedError } from "$lib/utils/errors";
  import {
    IconAlertCircle,
    IconFolderOpen,
    IconRefresh,
  } from "@tabler/icons-svelte";
  import { getErrorMessage } from "radashi";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import CommandGrid from "./CommandGrid.svelte";
  import type { CommandItem, CommandOrigin, ScopeFilter } from "./types";

  type Props = {
    query: string;
    scope?: ScopeFilter;
    /** 父组件在“安装成功 / 卸载成功”后自增该值，以触发重新拉取。 */
    refreshKey?: number;
  };
  let { query, scope = "all", refreshKey = 0 }: Props = $props();

  let deletingId = $state<string | null>(null);
  let exportingId = $state<string | null>(null);
  let refreshing = $state(false);

  const trimmed = $derived(query.trim());

  /**
   * 分来源多次调用 `commandsStore.filter`：
   * - 因为 filter 内部基于「合并后视图」返回结果，同一命令只会命中一个 origin；
   * - 依次 project → global → builtin 拼接，顺序与 store 内部合并顺序一致；
   * - 这样 UI 不必依赖 store 暴露内部 SourcedCommand 类型即可拿到 origin。
   */
  const filtered = $derived.by<CommandItem[]>(() => {
    const origins: CommandOrigin[] =
      scope === "all" ? ["project", "global", "builtin"] : [scope];
    const results: CommandItem[] = [];
    for (const origin of origins) {
      for (const cmd of commandsStore.filter(trimmed, origin)) {
        results.push({ command: cmd, origin });
      }
    }
    return results;
  });

  const isLoading = $derived(commandsStore.isLoading);
  const error = $derived(commandsStore.error);

  const emptyTitle = $derived.by(() => {
    if (trimmed) {
      if (scope === "builtin") return "没有匹配的内置外援";
      if (scope === "global") return "没有匹配的全局外援";
      if (scope === "project") return "没有匹配的项目外援";
      return "没有匹配的外援";
    }
    if (scope === "builtin") return "暂无内置外援";
    if (scope === "global") return "暂无全局外援";
    if (scope === "project") return "当前项目未提供外援";
    return "暂无可用外援";
  });

  const emptyDescription = $derived.by(() => {
    if (trimmed) return "换个关键词试试。";
    if (error) return error;
    return "外援会随应用与项目加载；本地安装功能即将上线。";
  });

  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      await commandsStore.refresh();
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    } finally {
      refreshing = false;
    }
  }

  async function openDir() {
    try {
      await commandsStore.openDirectory();
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    }
  }

  async function handleUninstall(item: CommandItem) {
    const name = item.command.label || item.command.id;
    const confirmed = await confirmStore.request({
      title: "卸载外援？",
      message: `将从本机移除「${name}」。已在进行的对话不受影响。`,
    });
    if (!confirmed) return;

    deletingId = item.command.id;
    try {
      await commandsStore.uninstall(item.command.id);
      toast.success(`已卸载「${name}」`);
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    } finally {
      deletingId = null;
    }
  }

  async function handleExport(item: CommandItem) {
    if (exportingId || deletingId) return;
    const name = item.command.label || item.command.id;
    exportingId = item.command.id;
    try {
      await commandsStore.exportToZip(item.command.id, name);
      toast.success(`已导出「${name}」`);
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    } finally {
      exportingId = null;
    }
  }

  onMount(() => {
    // init 幂等：仅在首次挂载时兜底拉取全局命令；
    // 项目级命令由 store 的 `project:loaded` hook 主动触发。
    void commandsStore.init();
  });

  // 仅在父组件请求“重新拉取”（安装/卸载成功后）时触发。
  // svelte-ignore state_referenced_locally
  let lastRefreshKey = refreshKey;
  $effect(() => {
    if (refreshKey !== lastRefreshKey) {
      lastRefreshKey = refreshKey;
      void refresh();
    }
  });
</script>

<div class="flex flex-col gap-4">
  <div
    class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
  >
    <p class="text-xs text-muted-foreground">
      {#if isLoading}加载中…{:else}共 {filtered.length} 个外援{/if}
    </p>
    <div class="flex items-center gap-2">
      <Button
        variant="outline"
        size="sm"
        class="gap-2 rounded-xl"
        onclick={openDir}
      >
        <IconFolderOpen size={16} stroke={1.5} /> 打开外援目录
      </Button>
      <Button
        variant="outline"
        size="sm"
        class="gap-2 rounded-xl"
        onclick={refresh}
        disabled={refreshing}
      >
        <IconRefresh
          size={16}
          stroke={1.5}
          class={refreshing ? "animate-spin" : ""}
        />
        刷新
      </Button>
    </div>
  </div>

  {#if error}
    <div
      class="flex items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-4 py-3 text-xs text-destructive"
      role="alert"
    >
      <IconAlertCircle size={16} stroke={1.5} class="shrink-0" />
      <span class="min-w-0 flex-1 truncate">{error}</span>
    </div>
  {/if}

  <CommandGrid
    {isLoading}
    items={filtered}
    {emptyTitle}
    {emptyDescription}
    {deletingId}
    {exportingId}
    onUninstall={handleUninstall}
    onExport={handleExport}
  />
</div>
