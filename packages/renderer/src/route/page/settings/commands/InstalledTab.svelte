<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import { commandsStore } from "$lib/store/local/commands.store.svelte";
  import { confirmStore } from "$lib/store/ui/confirm.svelte";
  import { dialogStore } from "$lib/store/ui/dialog.svelte";
  import { FeatureNotSupportedError } from "$lib/utils/errors";
  import {
    IconAlertCircle,
    IconFolderOpen,
    IconRefresh,
  } from "@tabler/icons-svelte";
  import { getErrorMessage } from "radashi";
  import { onMount } from "svelte";
  import { toast } from "svelte-sonner";
  import CommandEditorDialog from "./CommandEditorDialog.svelte";
  import CommandGrid from "./CommandGrid.svelte";
  import type {
    ChatCommand,
    CommandEditablePatch,
    CommandEditorResult,
    CommandItem,
    CommandKind,
    ScopeFilter,
  } from "./types";

  type Props = {
    query: string;
    scope?: ScopeFilter;
    /** 父组件在“安装成功 / 卸载成功”后自增该值，以触发重新拉取。 */
    refreshKey?: number;
  };
  let { query, scope = "all", refreshKey = 0 }: Props = $props();

  let deletingId = $state<string | null>(null);
  let exportingId = $state<string | null>(null);
  let editingId = $state<string | null>(null);
  let refreshing = $state(false);

  const trimmed = $derived(query.trim());

  /** 由 `userCmd` 推导种类；等价于 project-type 的 `system: !!` 判断。 */
  function classify(cmd: ChatCommand): CommandKind {
    return cmd.userCmd === true ? "user" : "builtin";
  }

  /**
   * 外援管理界面只管理全局命令：
   * - 走 `filterGlobal` 而非 `filter`，即使某条全局命令被项目级同名命令覆盖，
   *   也依然会出现在此列表（否则用户无从卸载/导出）；
   * - `BUILTIN_COMMANDS`（内建）与 `projectCommands`（项目级）被完全忽略；
   * - dev 命令按 `configStore.showDevUI` 由 store 统一决定是否返回。
   */
  const filtered = $derived.by<CommandItem[]>(() => {
    const kind = scope === "all" ? undefined : scope;
    return commandsStore
      .filterGlobal(trimmed, kind)
      .map((command) => ({ command, kind: classify(command) }));
  });

  const isLoading = $derived(commandsStore.globalLoading);
  const error = $derived(commandsStore.globalError);

  const emptyTitle = $derived.by(() => {
    if (trimmed) {
      if (scope === "builtin") return "没有匹配的内置外援";
      if (scope === "user") return "没有匹配的我的外援";
      return "没有匹配的外援";
    }
    if (scope === "builtin") return "暂无内置外援";
    if (scope === "user") return "还没有添加我的外援";
    return "暂无可用外援";
  });

  const emptyDescription = $derived.by(() => {
    if (trimmed) return "换个关键词试试。";
    if (error) return error;
    if (scope === "builtin") return "内置外援随应用提供。";
    if (scope === "user")
      return "点击上方「本地安装」导入外援包，或将外援放入外援目录后刷新。";
    return "外援会随应用加载；本地安装功能即将上线。";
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

  async function handleOpenDirectory(item: CommandItem) {
    try {
      await commandsStore.openCommandDirectory(item.command.id);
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
      if (await commandsStore.uninstall(item.command.id)) {
        toast.success(`已卸载「${name}」`);
      }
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
      if (await commandsStore.exportToZip(item.command.id, name)) {
        toast.success(`已导出「${name}」`);
      }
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

  /**
   * 编辑外援元信息。
   *
   * 交互顺序遵循「close 后再提交」：
   * 1. `safeShow` 打开编辑器，用户点击「保存」后对话框自身关闭并把差异交还；
   * 2. 关闭后再调用 `commandsStore.update`——避免对话框与列表刷新重叠；
   * 3. `editingId` 期间对应卡片的「编辑」按钮显示转圈，直到 update + refresh 完成。
   */
  async function handleEdit(item: CommandItem) {
    if (editingId || deletingId || exportingId) return;

    const orig = item.command;

    // 命令数据通过 props 注入，避免主进程二次读盘。
    // 返回 null 表示取消/关闭；返回对象表示用户主动保存（对话框内已校验 dirty）。
    const result = (await dialogStore.safeShow(
      CommandEditorDialog,
      { command: orig },
      { size: "xl6" },
    )) as CommandEditorResult | null;

    if (!result) return;

    const patch: CommandEditablePatch = {};
    if (result.id !== orig.id) patch.id = result.id;
    if (result.label !== (orig.label ?? "")) patch.label = result.label;
    if (result.icon !== (orig.icon ?? "")) patch.icon = result.icon;
    if (result.desc !== (orig.desc ?? "")) patch.desc = result.desc;

    // 防御性判空：对话框已用 dirty 过滤，正常不会走到这里。
    if (Object.keys(patch).length === 0) return;

    editingId = orig.id;
    try {
      if (await commandsStore.update(orig.id, patch)) {
        toast.success("已保存");
      }
    } catch (err) {
      if (err instanceof FeatureNotSupportedError) {
        toast.info(err.message);
      } else {
        toast.error(getErrorMessage(err));
      }
    } finally {
      editingId = null;
    }
  }

  onMount(() => {
    // init 幂等：仅在首次挂载时兜底拉取全局命令；
    // 项目级命令由 store 的 `project:loaded` hook 主动触发（与本界面无关）。
    // void commandsStore.init();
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
    {editingId}
    onUninstall={handleUninstall}
    onExport={handleExport}
    onOpenDirectory={handleOpenDirectory}
    onEdit={handleEdit}
  />
</div>
