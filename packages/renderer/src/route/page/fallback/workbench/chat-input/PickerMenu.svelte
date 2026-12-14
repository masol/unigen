<!-- packages/renderer/src/route/page/fallback/workbench/chat-input/PickerMenu.svelte -->
<!-- 通用工具/技能选择面板 · BlockUI 防闪烁 · 已选置顶 · 内建 / MCP 固定区 · 滚动分页 -->
<!-- 折叠规则：已选 / 内建 / MCP 三区可折叠；动态检索结果区固定展开 -->
<script lang="ts">
  import { BlockUi } from "$lib/components/ui/block-ui";
  import { configStore } from "$lib/store/config.svelte";
  import type { SelectedItem } from "$lib/store/local/msg.svelte";
  import { safeApi } from "$lib/utils/api";
  import { mcpCatalog, type McpCatalogItem } from "$lib/utils/mcp-catalog";
  import autoAnimate from "@formkit/auto-animate";
  import { IconChevronRight } from "@tabler/icons-svelte";
  import { onMount } from "svelte";
  import { slide } from "svelte/transition";
  import PickerItemRow, { type PickerItem } from "./PickerItemRow.svelte";
  import PickerMenuHeader from "./PickerMenuHeader.svelte";
  import PickerSearchBar from "./PickerSearchBar.svelte";

  let {
    kind,
    selectedItems = $bindable([] as SelectedItem[]),
    builtinItems = [],
    onClose = () => {},
    onChange = () => {},
    emptyLabel = "没有匹配的项，试试调整筛选词",
    searchPlaceholder,
  }: {
    kind: "tools" | "skills";
    /**
     * 已选项（$bindable，双向同步）。
     * 只保存 id + name：id 供服务端使用，name 供已选区展示。
     * description 等仅搜索结果列表需要的字段不进入已选项，避免项目级持久化冗余。
     */
    selectedItems?: SelectedItem[];
    /** 仅 tools 使用：固定在顶部的内建工具 */
    builtinItems?: PickerItem[];
    onClose?: () => void;
    /** 已选项变化后触发，用于父层异步持久化；参数为最小投影后的最新已选项。 */
    onChange?: (items: SelectedItem[]) => void;
    emptyLabel?: string;
    searchPlaceholder?: string;
  } = $props();

  const PAGE_SIZE = 20;
  const SEARCH_DEBOUNCE_MS = 250;

  /**
   * 折叠过渡结束后的兜底复查延迟。
   *
   * 折叠区使用 `transition:slide={{ duration: 200 }}`，动画期间容器的
   * `scrollHeight` 处于"过渡中间值"，无法反应真实是否已填满视口；
   * 因此在过渡结束后追加一次复查（200ms + 安全余量），
   * 保证首屏/折叠后腾出的空间能够被自动补载填满。
   */
  const COLLAPSE_SETTLE_DELAY_MS = 240;

  let query = $state("");
  let items = $state<PickerItem[]>([]);
  let loading = $state(false);
  let loadingMore = $state(false);
  let hasMore = $state(false);
  let error = $state<string | null>(null);

  /**
   * 当前 `items` / `hasMore` 对应的「已完成 query」（已 trim）。
   *
   * 为什么需要：
   *   用户在搜索框中打字时，`query` 会即时更新，但防抖尚未触发搜索；
   *   如果放任自动补载效应直接读取 `query.trim()`，就会用「新 query +
   *   旧 offset」发出错误请求。用 `loadedQuery` 显式绑定「items 归属的
   *   那个 query」，仅当两者一致时才允许自动补载，从根上杜绝这种竞态。
   */
  let loadedQuery = $state("");

  /** 折叠状态：已选 / 内建 / MCP。动态检索结果区固定展开，无状态。 */
  let selectedOpen = $state(true);
  let builtinOpen = $state(true);
  let mcpOpen = $state(true);

  let container = $state<HTMLDivElement>();
  let listEl = $state<HTMLDivElement>();
  let catalogItems = $state<McpCatalogItem[]>([]);

  // 非响应式控制器：避免无谓的 $state 依赖
  let searchTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  let searchSeq = 0;

  let selectedSet = $derived(new Set(selectedItems.map((it) => it.id)));
  let selectedDisplayItems = $derived(selectedItems.map(displaySelectedItem));
  let totalCount = $derived(selectedItems.length);

  let builtinIdSet = $derived(new Set(builtinItems.map((it) => it.id)));

  let title = $derived(kind === "tools" ? "附加工具" : "附加技能");
  let placeholder = $derived(
    searchPlaceholder ?? (kind === "tools" ? "筛选工具…" : "筛选技能…"),
  );

  function isMcpAllId(id: string): boolean {
    return id.startsWith("mcp:") && id.endsWith(":*") && id.length > 6;
  }

  function joinDescription(parts: Array<string | undefined>): string {
    return parts
      .filter((part): part is string => Boolean(part?.trim()))
      .join(" · ");
  }

  function displaySelectedItem(item: SelectedItem): SelectedItem {
    if (!isMcpAllId(item.id)) return item;

    const name = item.name?.trim() || item.id;
    if (name.startsWith("MCP:")) return item;

    return {
      ...item,
      name: `MCP: ${name}`,
    };
  }

  function itemMatchesQuery(item: PickerItem, q: string): boolean {
    if (!q) return true;
    const name = (
      item.name ??
      item.title ??
      item.label ??
      item.id
    ).toLowerCase();
    const desc = (item.description ?? item.desc ?? "").toLowerCase();
    return name.includes(q) || desc.includes(q);
  }

  // 未选的内建工具（参与本地筛选）
  let availableBuiltins = $derived.by<PickerItem[]>(() => {
    if (kind !== "tools" || builtinItems.length === 0) return [];
    const q = query.trim().toLowerCase();
    return builtinItems.filter((it) => {
      if (selectedSet.has(it.id)) return false;
      return itemMatchesQuery(it, q);
    });
  });

  /**
   * 全部 MCP 服务。
   *
   * 这里是“库”的语义，不是“当前可用项”的语义：
   *   - 已配置但禁用的 MCP 仍然展示，使用时由 ensureServer 自动启用；
   *   - catalog 中存在但尚未配置的 MCP 也展示，使用时自动配置；
   *   - 选中后写入 `mcp:<serverId>:*`，表示注入该 MCP 服务提供的全部工具。
   */
  let mcpItems = $derived.by<PickerItem[]>(() => {
    if (kind !== "tools") return [];

    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const byId = new Map<string, PickerItem>();

    for (const server of configStore.mcpServers) {
      const serverId = server.id?.trim();
      if (!serverId) continue;

      const enabled = server.enabled !== false;
      const transport = server.transport;
      const transportText =
        transport.type === "stdio"
          ? transport.command
            ? `stdio · ${transport.command}`
            : "stdio"
          : transport.url
            ? `${transport.type.toUpperCase()} · ${transport.url}`
            : transport.type.toUpperCase();

      const id = `mcp:${serverId}:*`;
      byId.set(id, {
        id,
        name: server.name?.trim() || serverId,
        description: joinDescription([
          "MCP 全量工具",
          enabled ? undefined : "已禁用（使用时将自动启用）",
          transportText,
        ]),
      });
    }

    for (const entry of catalogItems) {
      const serverId = entry.id.trim();
      if (!serverId) continue;

      const id = `mcp:${serverId}:*`;
      if (byId.has(id)) continue;

      byId.set(id, {
        id,
        name: entry.name?.trim() || serverId,
        description: joinDescription([
          "MCP 全量工具",
          entry.description,
          "预置服务（使用时自动配置）",
        ]),
      });
    }

    return Array.from(byId.values()).sort((a, b) =>
      (a.name ?? a.id).localeCompare(b.name ?? b.id),
    );
  });

  let mcpIdSet = $derived(new Set(mcpItems.map((it) => it.id)));

  // 未选的 MCP 服务（参与本地筛选）
  let availableMcp = $derived.by<PickerItem[]>(() => {
    if (kind !== "tools" || mcpItems.length === 0) return [];
    const q = query.trim().toLowerCase();
    return mcpItems.filter((it) => {
      if (selectedSet.has(it.id)) return false;
      return itemMatchesQuery(it, q);
    });
  });

  // 未选的检索结果（排除内建工具 / MCP 聚合项，避免与固定区重复）
  let availableItems = $derived(
    items.filter(
      (it) =>
        !selectedSet.has(it.id) &&
        !builtinIdSet.has(it.id) &&
        !mcpIdSet.has(it.id),
    ),
  );

  let showEmpty = $derived(
    !loading &&
      !error &&
      selectedItems.length === 0 &&
      availableBuiltins.length === 0 &&
      availableMcp.length === 0 &&
      availableItems.length === 0,
  );

  // 动态检索结果区是否需要显示"全部…"分组标题：
  // 仅当上方存在可折叠区（已选 / 内建 / MCP）之一时才需要，避免单区时的冗余标题。
  let showDynamicHeader = $derived(
    selectedItems.length > 0 ||
      availableBuiltins.length > 0 ||
      availableMcp.length > 0,
  );

  // 仅当完全没有任何可立即展示的内容（无已选、无内建、无 MCP、无搜索结果）时，
  // 才用 BlockUI 遮罩整块；否则已选/内建/MCP 区应立即可见，搜索加载态由结果区自行展示。
  let blocking = $derived(
    loading &&
      items.length === 0 &&
      selectedItems.length === 0 &&
      availableBuiltins.length === 0 &&
      availableMcp.length === 0,
  );

  /**
   * 将检索/内建/MCP 项转换为已选存储结构。
   * 仅保留 id + name：id 是服务端唯一需要的信息，name 用于已选区展示；
   * description 等仅搜索结果列表需要的字段不进入已选项。
   */
  function toSelected(item: PickerItem): SelectedItem {
    return {
      id: item.id,
      name: item.name ?? item.title ?? item.label ?? item.id,
    };
  }

  function toggle(item: PickerItem): void {
    let next: SelectedItem[];
    if (selectedSet.has(item.id)) {
      next = selectedItems.filter((x) => x.id !== item.id);
    } else {
      next = [...selectedItems, toSelected(item)];
    }
    selectedItems = next;
    onChange(next);
  }

  function clearSelection(): void {
    selectedItems = [];
    onChange([]);
  }

  async function runSearch(q: string, offset: number): Promise<void> {
    const seq = ++searchSeq;
    const isReset = offset === 0;

    if (isReset) {
      loading = true;
      error = null;
    } else {
      loadingMore = true;
    }

    try {
      const result =
        kind === "tools"
          ? await safeApi().agent.searchTools({
              query: q,
              limit: PAGE_SIZE,
              offset,
            })
          : await safeApi().agent.searchSkills({
              query: q,
              limit: PAGE_SIZE,
              offset,
            });

      if (seq !== searchSeq) return;

      const incoming = ((result?.items ?? []) as PickerItem[]).slice();
      items = isReset ? incoming : [...items, ...incoming];
      hasMore = result?.hasMore ?? false;

      // 防御：服务端声明 hasMore=true 却返回空页 → 立即收敛，
      // 阻断「自动补载 → 空页 → 再补载」的死循环（仅针对翻页）。
      if (!isReset && incoming.length === 0) {
        hasMore = false;
      }

      // 只有 reset 请求才更新归属 query —— 翻页请求共用同一 query。
      if (isReset) {
        loadedQuery = q;
      }
    } catch (err) {
      if (seq !== searchSeq) return;
      // 失败时保留旧列表（冻结内容），避免内容闪空
      error = err instanceof Error ? err.message : "加载失败";
    } finally {
      if (seq === searchSeq) {
        loading = false;
        loadingMore = false;
      }
    }
  }

  function handleSearchInput(value: string): void {
    query = value;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchTimer = undefined;
      void runSearch(query.trim(), 0);
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleScroll(e: Event): void {
    if (!hasMore || loading || loadingMore) return;
    const el = e.currentTarget as HTMLDivElement;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 40) {
      void runSearch(query.trim(), items.length);
    }
  }

  function retry(): void {
    void runSearch(query.trim(), 0);
  }

  onMount(() => {
    let disposed = false;

    void runSearch("", 0);

    void mcpCatalog
      .load()
      .then((catalog) => {
        if (disposed) return;
        catalogItems = [...catalog];
      })
      .catch((err) => {
        if (disposed) return;
        console.warn("[PickerMenu] 加载 MCP 目录失败", err);
      });

    return () => {
      disposed = true;
      if (searchTimer) clearTimeout(searchTimer);
    };
  });

  // 外部点击关闭：仅识别自己的 trigger，其它 trigger 视为外部（自然互斥）
  $effect(() => {
    if (typeof document === "undefined") return;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!container || !target) return;
      if (container.contains(target)) return;
      if (target.closest(`[data-menu-trigger="${kind}"]`)) return;
      onClose();
    };
    const timer = window.setTimeout(() => {
      document.addEventListener("mousedown", onPointerDown);
    }, 0);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("mousedown", onPointerDown);
    };
  });

  // ESC 关闭
  $effect(() => {
    if (typeof window === "undefined") return;
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeydown);
    return () => window.removeEventListener("keydown", onKeydown);
  });

  /**
   * 视口未填满时的自动补载。
   *
   * 触发场景（缺一不可）：
   *   1) 折叠区（已选 / 内建 / MCP）发生变化 —— 会腾出可视空间；
   *   2) `items.length` / 加载态 / `loadedQuery` 发生变化 —— 一次补载完成后，
   *      内容可能仍未填满视口，需要继续推进；
   *   3) 当前内容未产生滚动（`scrollHeight <= clientHeight`）——
   *      此时用户无法通过 `handleScroll` 触发翻页，必须由本效应补齐。
   *
   * 关键约束：
   *   - 仅在 `loadedQuery === query.trim()` 时才补载 —— 避免「用户刚敲了新
   *     query 但防抖未触发」的瞬间，用旧 offset 拼出新 query 的错误请求；
   *   - `items.length === 0` 直接跳过 —— 无内容可分页，杜绝后端 hasMore 异常
   *     时形成死循环；
   *   - 存在 `error` 直接跳过 —— 用户需先点击「重试」，避免反复打后端；
   *   - `loading` / `loadingMore` 期间跳过，防止并发请求打乱偏移。
   *
   * 折叠动画期间 `scrollHeight` 仍在滑动，立即读取可能是过渡中间值；
   * 因此在 `COLLAPSE_SETTLE_DELAY_MS` 后再复查一次。效应重跑时旧定时器
   * 由 cleanup 主动清理，不会叠加。
   */
  $effect(() => {
    // 折叠状态是「可视化空档」的根因，显式登记依赖。
    void [mcpOpen, builtinOpen, selectedOpen];
    // 结果集大小变化后，需要重新评估是否仍可继续补齐一页。
    void items.length;

    if (!listEl) return;

    const tryLoadMore = () => {
      if (!listEl) return;
      if (error) return;
      if (!hasMore || loading || loadingMore) return;
      if (loadedQuery !== query.trim()) return;
      if (items.length === 0) return;
      // 仍有滚动条时让用户通过 handleScroll 自行触发，避免无意义请求。
      if (listEl.scrollHeight > listEl.clientHeight + 1) return;
      void runSearch(query.trim(), items.length);
    };

    // 立即评估：覆盖「非动画型」状态变化（例如上一次补载完成）。
    tryLoadMore();

    // 延迟评估：折叠过渡结束后 scrollHeight 才稳定。
    const timer = window.setTimeout(tryLoadMore, COLLAPSE_SETTLE_DELAY_MS);
    return () => window.clearTimeout(timer);
  });

  // ── 可折叠区标题（已选 / 内建 / MCP 复用） ───────────────────────
  // 动态检索结果区不使用本 snippet（固定展开）。
  // 命名与 a11y：button + aria-expanded；ChevronRight 通过 rotate-90 表示展开态。
</script>

{#snippet sectionHeader(
  label: string,
  count: number,
  open: boolean,
  onToggle: () => void,
)}
  <button
    type="button"
    onclick={onToggle}
    aria-expanded={open}
    class="flex w-full items-center gap-1 rounded-md px-2 pt-1 pb-1.5 text-left transition-colors hover:bg-accent/40"
  >
    <IconChevronRight
      size={10}
      stroke={2.5}
      class="shrink-0 text-muted-foreground/70 transition-transform duration-200 {open
        ? 'rotate-90'
        : ''}"
    />
    <span
      class="text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70"
    >
      {label}
      <span class="text-muted-foreground/50">({count})</span>
    </span>
  </button>
{/snippet}

<div
  bind:this={container}
  class="absolute bottom-full left-0 z-50 mb-2 w-96 overflow-hidden rounded-xl border border-border/50 bg-popover shadow-xl animate-slide-up"
  role="dialog"
  aria-label={title}
>
  <PickerMenuHeader
    {title}
    count={totalCount}
    onClear={clearSelection}
    {onClose}
  />

  <PickerSearchBar value={query} {placeholder} onInput={handleSearchInput} />

  <!-- 固定高度 h-72 + overflow-x-hidden：杜绝长描述撑宽触发水平滚动条 → 遮挡右侧垂直滚动条 -->
  <BlockUi
    {blocking}
    message={kind === "tools" ? "正在检索工具…" : "正在检索技能…"}
    opacity={0.4}
    blur
  >
    <div
      bind:this={listEl}
      onscroll={handleScroll}
      class="h-72 overflow-y-auto overflow-x-hidden p-1.5"
    >
      <!-- 已选区（始终渲染，不依赖搜索结果加载状态） -->
      {#if selectedItems.length > 0}
        {@render sectionHeader(
          "已选",
          selectedItems.length,
          selectedOpen,
          () => (selectedOpen = !selectedOpen),
        )}
        {#if selectedOpen}
          <div transition:slide={{ duration: 200 }} class="overflow-hidden">
            <div class="mb-1 flex flex-col gap-0.5" use:autoAnimate>
              {#each selectedDisplayItems as it (it.id)}
                <PickerItemRow item={it} selected onToggle={() => toggle(it)} />
              {/each}
            </div>
          </div>
        {/if}
      {/if}

      <!-- 内建工具固定区（可折叠，始终渲染，不依赖搜索结果加载状态） -->
      {#if availableBuiltins.length > 0}
        {@render sectionHeader(
          "内建",
          availableBuiltins.length,
          builtinOpen,
          () => (builtinOpen = !builtinOpen),
        )}
        {#if builtinOpen}
          <div transition:slide={{ duration: 200 }} class="overflow-hidden">
            <div class="mb-1 flex flex-col gap-0.5" use:autoAnimate>
              {#each availableBuiltins as it (it.id)}
                <PickerItemRow item={it} onToggle={() => toggle(it)} />
              {/each}
            </div>
          </div>
        {/if}
      {/if}

      <!-- MCP 固定区（可折叠，始终渲染，不依赖搜索结果加载状态） -->
      {#if availableMcp.length > 0}
        {@render sectionHeader(
          "MCP",
          availableMcp.length,
          mcpOpen,
          () => (mcpOpen = !mcpOpen),
        )}
        {#if mcpOpen}
          <div transition:slide={{ duration: 200 }} class="overflow-hidden">
            <div class="mb-1 flex flex-col gap-0.5" use:autoAnimate>
              {#each availableMcp as it (it.id)}
                <PickerItemRow item={it} onToggle={() => toggle(it)} />
              {/each}
            </div>
          </div>
        {/if}
      {/if}

      <!-- 动态检索结果区（固定展开，不可折叠；仅本区受搜索加载状态影响） -->
      {#if loading && items.length === 0}
        <div
          class="flex items-center justify-center gap-1.5 py-4 text-xs text-muted-foreground"
        >
          <span
            class="size-3 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground"
          ></span>
          <span>{kind === "tools" ? "正在检索工具…" : "正在检索技能…"}</span>
        </div>
      {:else if error && items.length === 0}
        <div
          class="flex flex-col items-center justify-center gap-2 px-3 py-6 text-center"
        >
          <p class="text-xs text-destructive">{error}</p>
          <button
            type="button"
            onclick={retry}
            class="rounded-lg border border-border/50 px-2.5 py-1 text-xs text-foreground transition-colors hover:bg-accent"
          >
            重试
          </button>
        </div>
      {:else}
        {#if availableItems.length > 0}
          {#if showDynamicHeader}
            <p
              class="px-2 pt-1 pb-1.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground/70"
            >
              {kind === "tools" ? "单个MCP工具" : "全部技能"}
            </p>
          {/if}
          <div class="flex flex-col gap-0.5" use:autoAnimate>
            {#each availableItems as it (it.id)}
              <PickerItemRow item={it} onToggle={() => toggle(it)} />
            {/each}
          </div>
        {/if}

        <!-- 空态 -->
        {#if showEmpty}
          <div class="flex items-center justify-center px-3 py-6">
            <p class="text-xs text-muted-foreground">{emptyLabel}</p>
          </div>
        {/if}
      {/if}

      {#if loadingMore}
        <div
          class="flex items-center justify-center gap-1.5 py-2 text-xs text-muted-foreground"
        >
          <span
            class="size-3 animate-spin rounded-full border-2 border-muted-foreground/30 border-t-muted-foreground"
          ></span>
          <span>加载更多…</span>
        </div>
      {/if}

      {#if error && items.length > 0}
        <div
          class="flex items-center justify-center gap-2 py-1.5 text-xs text-destructive"
        >
          <span>{error}</span>
          <button type="button" onclick={retry} class="underline">
            重试
          </button>
        </div>
      {/if}
    </div>
  </BlockUi>
</div>
