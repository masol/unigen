<!-- 工作台头部：任务信息 + 当前对话操作 toolbar（搜索 / 目录 / 命令显隐 / 思考显隐 / 自动续写 / 收起全部 / 清空） -->
<script lang="ts">
  import ProjectTypeEditorDialog, {
    type ProjectTypeMeta,
  } from "$lib/components/dialog/ProjectTypeEditorDialog.svelte";
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { Button } from "$lib/components/ui/button";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { searchStore } from "$lib/store/local/search.svelte";
  import { hasAnyAutoTask } from "$lib/store/local/sess/session.types";
  import { sessionStore } from "$lib/store/local/session.store.svelte";
  import { projectStore } from "$lib/store/project.svelte";
  import { dialogStore } from "$lib/store/ui/dialog.svelte";
  import { safeApi } from "$lib/utils/api";
  import {
    IconArrowsMaximize,
    IconArrowsMinimize,
    IconBolt,
    IconEye,
    IconEyeOff,
    IconFolderOpen,
    IconMessage2Off,
    IconPencil,
    IconSearch,
    IconTerminal2,
    IconTrash,
  } from "@tabler/icons-svelte";
  import SearchBar from "./search/SearchBar.svelte";

  let { onClear = () => {} }: { onClear?: () => void } = $props();

  let openingFolder = $state(false);

  type SavedProjectTypeMeta = {
    entry: { icon: string; name: string; description: string };
  };

  function applyProjectTypeMeta(meta: SavedProjectTypeMeta) {
    projectStore.setIcon(meta.entry.icon);
    projectStore.setHeader({
      title: meta.entry.name,
      detail: meta.entry.description,
    });
  }

  async function openProjectTypeEditor() {
    const meta = (await dialogStore.safeShow(
      ProjectTypeEditorDialog,
      {},
      {
        size: "xl6",
      },
    )) as ProjectTypeMeta | null;
    if (meta) applyProjectTypeMeta(meta);
  }

  async function openFolder() {
    if (!projectStore.path || openingFolder) return;
    openingFolder = true;
    try {
      await safeApi().system.showItemInFolder({
        path: [projectStore.path, "meta"],
      });
    } finally {
      openingFolder = false;
    }
  }

  let icon = $derived(projectStore.icon || "IconMessageCircle");
  let hasMessages = $derived(messageStore.hasMessages);
  let busy = $derived(
    messageStore.isLoading ||
      messageStore.isReloading ||
      messageStore.isDeleting,
  );
  let tracesVisible = $derived(messageStore.tracesVisible);
  let commandsVisible = $derived(messageStore.commandsVisible);
  let searchOpen = $derived(searchStore.isOpen);

  let allCollapsed = $derived.by(() => {
    const msgs = messageStore.messages;
    if (msgs.length === 0) return false;
    return msgs.every((msg) => messageStore.collapsedMessages[msg.id] === true);
  });

  // ── 自动续写：绑定当前活跃会话 ──
  const activeSession = $derived(
    sessionStore.sessions.find((s) => s.id === sessionStore.activeSessionId),
  );
  const hasAutoTask = $derived(hasAnyAutoTask(activeSession?.extra));

  async function handleOpenAutoTask() {
    if (!activeSession) return;
    await sessionStore.openAutoTaskDialog(activeSession.id);
  }
</script>

<header
  class="relative shrink-0 border-b border-border/50 bg-card/50 backdrop-blur-sm"
>
  <div class="flex items-center justify-between gap-4 px-4 py-3 sm:px-6">
    <!-- 左：图标（点击编辑团队模板）+ 任务名 + 详情 -->
    <div class="flex min-w-0 items-center gap-3">
      <button
        type="button"
        onclick={openProjectTypeEditor}
        title="编辑团队信息"
        aria-label="编辑团队信息"
        class="group relative flex size-9 shrink-0 items-center justify-center rounded-xl border border-border/50 bg-background transition-colors duration-200 hover:border-primary/40 hover:bg-primary/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <RuntimeIcon
          name={icon}
          size={18}
          stroke={1.5}
          class="text-primary transition-opacity duration-200 group-hover:opacity-0 group-focus-visible:opacity-0"
        />
        <span
          class="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
          aria-hidden="true"
        >
          <IconPencil size={16} stroke={1.5} class="text-primary" />
        </span>
      </button>

      <div class="flex min-w-0 flex-col leading-tight">
        <h1 class="truncate text-sm font-medium text-foreground">
          {projectStore.title || "Agent 对话"}
        </h1>

        <div class="flex items-center gap-2 text-xs text-muted-foreground">
          {#if projectStore.detail}
            <span class="truncate">
              {projectStore.detail}
            </span>
          {/if}
        </div>
      </div>
    </div>

    <!-- 右：当前对话操作 toolbar（icon-only） -->
    <div class="flex shrink-0 items-center gap-0.5">
      <!--
        搜索按钮 · 置于 toolbar 首位
          - 仅在 hasMessages 时出现（空会话没有可搜索的内容，显示会误导）
          - 搜索打开时：背景强化（primary/10），与 SearchBar 状态一致
          - Ctrl/Cmd+F 由 Workbench 的全局键盘处理器转发（这里只处理点击）
      -->
      {#if hasMessages}
        <!--
          search button · 本轮修改：
            - 去掉 `disabled={busy}` —— 用户期望"AI 正在生成（streaming）时也能搜"
              `busy` 含 isLoading；去掉后，streaming 时点它一样能开关搜索。
              （`.isReloading` / `.isDeleting` 期间 SearchBar 也照常可开关，只是短暂可能
              看不到 hits —— 但不会崩，也不影响其它按钮行为。为简：全不禁。）
            - 顺手把 title 里硬编码的 "Ctrl/Cmd+F" 改为通用文案 —— 用户热键可配
              (chat.search)，硬编码会误导。
            其它按钮（命令显隐、思考显隐、全折叠、清空）仍保留 `disabled={busy}` 不动。
        -->
        <Button
          variant="ghost"
          size="icon"
          onclick={() => searchStore.toggle()}
          title="搜索对话"
          aria-label="搜索对话"
          aria-pressed={searchOpen}
          class={[
            "group size-8 rounded-lg transition-all duration-200 active:scale-90",
            searchOpen
              ? "bg-primary/10 text-primary hover:bg-primary/15 hover:text-primary"
              : "text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent/80",
          ].join(" ")}
        >
          <IconSearch
            size={16}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        </Button>
      {/if}

      <!-- 自动续写入口：点击直接打开对话框；已启用时高亮 + 右上角小圆点 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={handleOpenAutoTask}
        disabled={!activeSession}
        title="自动续写"
        aria-label="自动续写"
        class={[
          "group relative size-8 rounded-lg transition-all duration-200 active:scale-90",
          hasAutoTask
            ? "text-primary hover:bg-primary/10 hover:text-primary active:bg-primary/20"
            : "text-muted-foreground hover:bg-accent hover:text-foreground active:bg-accent/80",
        ].join(" ")}
      >
        <IconBolt
          size={16}
          stroke={1.5}
          class="transition-transform duration-200 group-active:scale-110"
        />
        {#if hasAutoTask}
          <span
            class="absolute right-1 top-1 size-1.5 rounded-full bg-primary"
            aria-hidden="true"
          ></span>
        {/if}
      </Button>

      <Button
        variant="ghost"
        size="icon"
        onclick={openFolder}
        disabled={openingFolder || !projectStore.path}
        title="打开项目目录"
        aria-label="打开项目目录"
        class="group size-8 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
      >
        <IconFolderOpen
          size={16}
          stroke={1.5}
          class="transition-transform duration-200 group-active:scale-110"
        />
      </Button>

      {#if hasMessages}
        <!--
          命令类消息显隐：位于「隐藏全部思考」左侧。
          与思考显隐在语义上并列（都是"按类型过滤对话流"），因此使用完全同构
          的按钮样式（同尺寸、同 hover、同 aria-pressed 语义），保证 header
          toolbar 的一致性。
          图标：可见时用 IconTerminal2（命令提示符意象），隐藏时用 IconMessage2Off
          （强调"被遮蔽的对话"），配合 aria-pressed 一望便知当前状态。
        -->
        <Button
          variant="ghost"
          size="icon"
          onclick={() => messageStore.toggleCommandsVisible()}
          disabled={busy}
          title={commandsVisible ? "隐藏全部外援消息" : "显示全部外援消息"}
          aria-label={commandsVisible ? "隐藏全部外援消息" : "显示全部外援消息"}
          aria-pressed={commandsVisible}
          class="group size-8 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
        >
          {#if commandsVisible}
            <IconTerminal2
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {:else}
            <IconMessage2Off
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {/if}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onclick={() => messageStore.toggleTracesVisible()}
          disabled={busy}
          title={tracesVisible ? "隐藏全部思考信息" : "显示全部思考信息"}
          aria-label={tracesVisible ? "隐藏全部思考信息" : "显示全部思考信息"}
          aria-pressed={tracesVisible}
          class="group size-8 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
        >
          {#if tracesVisible}
            <IconEye
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {:else}
            <IconEyeOff
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {/if}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onclick={() => messageStore.toggleAllMessages()}
          disabled={busy}
          title={allCollapsed ? "展开全部消息" : "收起全部消息"}
          aria-label={allCollapsed ? "展开全部消息" : "收起全部消息"}
          class="group size-8 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
        >
          {#if allCollapsed}
            <IconArrowsMaximize
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {:else}
            <IconArrowsMinimize
              size={16}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {/if}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          onclick={onClear}
          disabled={busy}
          title="清空对话"
          aria-label="清空对话"
          class="group size-8 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-destructive/10 hover:text-destructive active:scale-90 active:bg-destructive/20"
        >
          <IconTrash
            size={16}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        </Button>
      {/if}
    </div>
  </div>

  <!--
    搜索栏以 absolute inset-0 覆盖整个 header。
    header 需 `relative`（本组件 div 已加 relative），确保 SearchBar 的
    `absolute inset-0` 以 header 为锚点。
  -->
  {#if searchOpen}
    <SearchBar />
  {/if}
</header>
