<!-- packages/renderer/src/route/page/settings/_shared/AgentDirPicker.svelte -->
<!--
  Agent 目录（= 与目标项目通信的目录）选择器（channels / croner 共用）。

  - 触发器：显示当前项目名（basename），有值时提供 X 清除；
  - 下拉：搜索框 + recents 列表（已剔除 other 调用方占用的路径）+「选择项目…」；
  - 搜索：PinyinFuseSearch，支持中文 / 拼音 / 首字母；
  - 菜单用 `position: fixed`（外层 ScrollArea 会裁剪 absolute 菜单），
    滚动 / 缩放 / 点击外部 / Esc 一律关闭，不做复杂位置追踪。

  API 契约：
    value          —— 当前 agentDir（空串表示未设置）
    excludePaths   —— 其它占用方已选路径，在候选列表中剔除（默认 []，即不剔除）
    open           —— 下拉菜单开关（可 bind；支持父组件"编程式打开"，
                      典型用途：让外部『状态按钮』把用户目光引到这个选择器）
    highlightClear —— 引导用户点击「清除」按钮（对清除按钮做放大 + ring + pulse）
    onCommit       —— 选定或清除时回调；空串代表清除
    onPickProject  —— 点击「选择项目…」时回调

  channels 传入自己的 excludePaths 以避免多通道共用同一项目；
  croner 不传（= 允许不同条目使用相同项目，按需方语义）。
-->
<script lang="ts">
  import { RuntimeIcon } from "$lib/components/runtimeicon";
  import { recentProjectsStore } from "$lib/store/recent-projects.svelte";
  import { PinyinFuseSearch } from "$lib/utils/fuse";
  import {
    IconChevronDown,
    IconFolder,
    IconFolderOpen,
    IconSearch,
    IconX,
  } from "@tabler/icons-svelte";
  import { tick } from "svelte";

  type Props = {
    /** 当前 agentDir（空串表示未设置）。 */
    value?: string;
    /** 其它占用方已占用的目录：列表里剔除，避免重复。 */
    excludePaths?: string[];
    disabled?: boolean;
    /**
     * 下拉菜单是否展开。
     *
     * - 内部 toggle / 外部交互都会读写此 prop（`$bindable`）;
     * - 父组件可以直接把它设为 true —— 本组件会补齐位置计算并聚焦
     *   搜索框，效果等同于用户点击了「展开资料列表」按钮。
     * - 未传入时（croner 等未使用此能力的调用方）行为与旧版等价。
     */
    open?: boolean;
    /**
     * 引导用户点击「清除」按钮：对清除按钮施加放大 + ring + pulse 高亮。
     *
     * 只在 `hasValue && !disabled` 时生效。
     */
    highlightClear?: boolean;
    /** 选定或清除目录时回调；空串代表清除。 */
    onCommit?: (value: string) => void;
    /** 点击「选择项目…」时回调。 */
    onPickProject?: () => void;
  };

  let {
    value = "",
    excludePaths = [],
    disabled = false,
    open = $bindable(false),
    highlightClear = false,
    onCommit,
    onPickProject,
  }: Props = $props();

  const MENU_WIDTH = 320;
  const MENU_EST_HEIGHT = 360;

  let query = $state("");
  let rootEl = $state<HTMLDivElement | null>(null);
  let triggerEl = $state<HTMLDivElement | null>(null);
  let searchInput = $state<HTMLInputElement | null>(null);
  let menuPos = $state({ top: 0, left: 0, width: MENU_WIDTH });

  const hasValue = $derived(value.trim() !== "");

  function projectLabel(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || path;
  }

  // recents 中剔除其它占用的路径
  const candidates = $derived(
    recentProjectsStore.projects.filter((p) => !excludePaths.includes(p.path)),
  );

  const searcher = $derived(
    new PinyinFuseSearch(
      candidates.map((p) => ({
        id: p.path,
        text: `${projectLabel(p.path)} ${p.path}`,
      })),
      { threshold: 0.4, ignoreLocation: true },
    ),
  );

  const filtered = $derived.by(() => {
    const q = query.trim();
    if (!q) return candidates;
    const byPath = new Map(candidates.map((p) => [p.path, p] as const));
    return searcher
      .search(q)
      .map((id) => byPath.get(id as string))
      .filter((p): p is (typeof candidates)[number] => p !== undefined);
  });

  /**
   * 清除按钮的动态 class（三态）：
   *   - 无值：invisible（保留占位，避免宽度抖动）
   *   - 有值 + 引导：放大 + amber ring + pulse（高亮点击目标）
   *   - 有值 + 常规：淡灰，hover 时变深
   */
  const clearButtonClass = $derived.by(() => {
    if (!hasValue) return "invisible";
    if (highlightClear && !disabled) {
      return [
        "z-10 scale-[1.4]",
        "text-amber-700 dark:text-amber-300",
        "bg-amber-50 dark:bg-amber-950/40",
        "ring-2 ring-amber-400 ring-offset-1 ring-offset-background",
        "animate-pulse hover:bg-amber-100 dark:hover:bg-amber-950/60",
      ].join(" ");
    }
    return "text-muted-foreground/60 hover:text-foreground";
  });

  /** 只根据 triggerEl 当前位置算菜单位置，幂等。 */
  function computeMenuPos(): void {
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const width = Math.min(MENU_WIDTH, window.innerWidth - 16);
    const left = Math.max(
      8,
      Math.min(rect.right - width, window.innerWidth - width - 8),
    );
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < MENU_EST_HEIGHT && rect.top > spaceBelow;
    const top = openUp
      ? Math.max(8, rect.top - MENU_EST_HEIGHT - 4)
      : rect.bottom + 4;
    menuPos = { top, left, width };
  }

  function openMenu(): void {
    if (disabled) return;
    open = true;
  }

  function close(): void {
    open = false;
    query = "";
  }

  function toggle(): void {
    if (open) close();
    else openMenu();
  }

  function select(path: string): void {
    onCommit?.(path);
    close();
  }

  function clear(): void {
    onCommit?.("");
    close();
  }

  function pick(): void {
    onPickProject?.();
    close();
  }

  /**
   * `wasOpen` 用于区分「菜单刚刚被打开」这一帧，让 `$effect` 里做
   * 「位置计算 + recents 预加载」这类一次性副作用。不能用 `$state`——
   * 它不是响应式数据，只是 effect 内的本地记忆。
   */
  let wasOpen = false;

  $effect(() => {
    if (!open) {
      wasOpen = false;
      return;
    }

    // 首次打开（无论是用户交互还是父组件编程式触发的）
    if (!wasOpen) {
      computeMenuPos();
      if (recentProjectsStore.projects.length === 0) {
        void recentProjectsStore.load();
      }
      wasOpen = true;
    }

    // 聚焦搜索框（tick 等待 DOM 挂载后再 focus）
    void tick().then(() => {
      if (open) searchInput?.focus();
    });

    // 全局监听：点击外部 / Esc / 滚动（菜单外）/ 缩放 → 关闭
    const onPointerDown = (e: MouseEvent) => {
      if (rootEl && !rootEl.contains(e.target as Node)) close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    const onScroll = (e: Event) => {
      if (rootEl && e.target instanceof Node && rootEl.contains(e.target)) {
        return;
      }
      close();
    };
    const onResize = () => close();

    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);

    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  });
</script>

<!--
  触发器宽度使用 clamp 固定：路径长度变化只影响内部截断，不再改变
  选择器自身宽度，从而避免整行布局闪烁。
-->
<div
  class="relative w-[clamp(12rem,18vw,16rem)] min-w-0 shrink-0"
  bind:this={rootEl}
>
  <!-- 触发器：目录名 / 清除 / 展开箭头 -->
  <div
    bind:this={triggerEl}
    class={[
      "flex h-9 w-full min-w-0 items-center rounded-lg border text-xs transition-colors",
      disabled
        ? "border-border/40 bg-muted/40 text-muted-foreground/50"
        : "border-border/60 bg-background",
      open && "ring-2 ring-ring",
    ]}
  >
    <button
      type="button"
      class="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-l-lg px-2.5 text-left disabled:cursor-not-allowed"
      {disabled}
      onclick={toggle}
      title={value || "选择目标项目"}
      aria-haspopup="true"
      aria-expanded={open}
    >
      <IconFolder
        size={14}
        stroke={1.5}
        class="shrink-0 text-muted-foreground"
      />
      <span class="min-w-0 flex-1 truncate">
        {hasValue ? projectLabel(value) : "选择目标项目"}
      </span>
    </button>

    <!--
      清除按钮始终占位（无值时 invisible），避免值出现/清除时主按钮
      可用宽度变化造成内部文字位置抖动。
    -->
    <button
      type="button"
      class={[
        "flex h-full items-center rounded-md px-1.5 transition-all duration-300 disabled:cursor-not-allowed",
        clearButtonClass,
      ]}
      disabled={disabled || !hasValue}
      onclick={clear}
      title={hasValue ? "清除项目" : undefined}
      aria-label="清除项目"
      aria-hidden={!hasValue}
      tabindex={hasValue ? 0 : -1}
    >
      <IconX size={12} stroke={1.5} />
    </button>

    <button
      type="button"
      class="flex h-full items-center rounded-r-lg px-1.5 text-muted-foreground/70 transition-colors hover:text-foreground disabled:cursor-not-allowed"
      {disabled}
      onclick={toggle}
      aria-label="展开目录列表"
    >
      <IconChevronDown size={14} stroke={1.5} />
    </button>
  </div>

  <!-- 下拉菜单 -->
  {#if open}
    <div
      class="fixed z-50 flex max-h-[70vh] flex-col overflow-hidden rounded-xl border border-border/60 bg-popover text-popover-foreground shadow-lg"
      style:top={`${menuPos.top}px`}
      style:left={`${menuPos.left}px`}
      style:width={`${menuPos.width}px`}
    >
      <!-- 搜索 -->
      <div class="shrink-0 border-b border-border/40 p-2">
        <div class="relative">
          <IconSearch
            size={14}
            stroke={1.5}
            class="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground"
          />
          <input
            bind:this={searchInput}
            bind:value={query}
            placeholder="搜索最近项目…"
            class="h-8 w-full rounded-md border border-border/40 bg-background pl-8 pr-2 text-xs outline-none focus:ring-1 focus:ring-ring"
          />
        </div>
      </div>

      <!-- recents（去重后） -->
      <div class="min-h-0 flex-1 overflow-y-auto py-1">
        {#if filtered.length === 0}
          <div class="px-3 py-6 text-center text-xs text-muted-foreground">
            {query ? "未找到匹配的项目" : "暂无可用最近项目"}
          </div>
        {:else}
          {#each filtered as p (p.path)}
            <button
              type="button"
              class={[
                "flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-muted",
                p.path === value && "bg-primary/10",
              ]}
              onclick={() => select(p.path)}
            >
              <RuntimeIcon
                name={p.icon}
                size={14}
                stroke={1.5}
                class="shrink-0 text-muted-foreground"
              />
              <span class="min-w-0 flex-1">
                <span class="block truncate text-xs font-medium">
                  {projectLabel(p.path)}
                </span>
                <span
                  class="block truncate font-mono text-[11px] text-muted-foreground/70"
                >
                  {p.path}
                </span>
              </span>
            </button>
          {/each}
        {/if}
      </div>

      <!-- 最后一项：选择项目 -->
      <div class="shrink-0 border-t border-border/40 p-1">
        <button
          type="button"
          class="flex w-full items-center gap-2 rounded-md px-3 py-2 text-left text-xs transition-colors hover:bg-muted"
          onclick={pick}
        >
          <IconFolderOpen
            size={14}
            stroke={1.5}
            class="shrink-0 text-primary"
          />
          选择项目…
        </button>
      </div>
    </div>
  {/if}
</div>
