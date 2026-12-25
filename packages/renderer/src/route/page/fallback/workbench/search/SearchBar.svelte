<!-- packages/renderer/src/route/page/fallback/workbench/search/SearchBar.svelte -->
<!--
  搜索栏 · 覆盖 header 位置浮出（absolute inset-0）。

  交互：
- 自动聚焦（首次打开 + 再次打开）
- 计数显示「i / n」（无结果时显示「无结果」；正则有误时显示「正则无效」）
- 上一处 / 下一处（Enter / Shift+Enter）
- 大小写敏感 / 全字匹配 / 正则表达式 / 含 trace / 含用户消息（四+一枚切换按钮）
- 「关闭」按钮（×：完全 reset + close）

  快捷键：
  - Enter         → 下一处
  - Shift + Enter → 上一处
  - Esc           → 关闭（等同 ×，会 reset）

  备注：全局 Escape 关闭改由 Workbench 的全局键盘处理器负责（见 Workbench.svelte）；
  input 内的 Esc 分支保留 —— 它只负责 input 聚焦时的快速响应，会 preventDefault 并把
  冒泡挡在 defaultPrevented 判断上，不会重复触发。

  定位锚点：父层 WorkbenchHeader 已有 `relative`，本组件以 `absolute inset-0` 覆盖
  header 内容（含左侧团队标题 + 右侧 toolbar）。这让"搜索状态"成为强焦点模态，
  与 Cherry Studio 等搜索条体验一致。

  ✨ 本轮修复（2025-01 高亮不显示 bug）：
    - 原 `background-color: hsl(var(--primary) / 0.32)` 在本项目的 OKLCH 主题下
      是 IACVT（`--primary` 是 `oklch(...)` 不是 HSL 三元组），整条声明被丢弃 →
      `background-color` 退化为 `transparent` → 覆盖 UA 默认 `<mark>` 黄底 →
      用户"计数命中、DOM 里有 7 个 mark、但视觉上什么都没有"的根因。
    - 改为 amber-400 @ 70%（+ hover 到 amber-300），是搜索高亮的语义标准色，
      双主题可见，不依赖 --primary 的语法形态。
-->
<script lang="ts">
  import { searchStore } from "$lib/store/local/search.svelte";
  import {
    IconAbc,
    IconChevronDown,
    IconChevronUp,
    IconLetterCase,
    IconRegex,
    IconSearch,
    IconTerminal2,
    IconUser,
    IconX,
  } from "@tabler/icons-svelte";

  let inputEl = $state<HTMLInputElement>();

  /**
   * 每次 isOpen 变为 true 时自动聚焦并 select 现有 query。
   * 之所以要 select：用户可能常用"在已有结果上修改"的路径，选中全文便于
   * 直接重打新 query（或按 Enter 跳转）。
   */
  $effect(() => {
    if (!searchStore.isOpen) return;
    const el = inputEl;
    if (!el) return;
    el.focus();
    // 使用 queueMicrotask 延后一点，确保 focus 真的落在<input>上
    queueMicrotask(() => el.select());
  });

  function handleInput(event: Event) {
    const v = (event.currentTarget as HTMLInputElement).value;
    searchStore.query = v;
    // 主动把 activeIndex 归零：用户一旦改写 query，语义上就是"又是一次新搜索"
    searchStore.activeIndex = 0;
  }

  function handleKeydown(event: KeyboardEvent) {
    // IME 组合期间不处理 Enter（视为输入结束）
    if (event.isComposing) return;

    if (event.key === "Enter") {
      event.preventDefault();
      if (event.shiftKey) searchStore.prev();
      else searchStore.next();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      handleClose();
      return;
    }
  }

  /**
   * × 按钮 / Esc：完全 reset 后关闭。
   * 与 store.close() 区分：后者仅隐藏，保留 query/options（适合"再看一眼"）；
   * × 是"我结束了，清场"。用户明确反馈过跨项目场景的污染问题，所以 ×
   * 走完全 reset 语义。
   */
  function handleClose() {
    searchStore.reset();
    searchStore.close();
  }

  // 打字 → 搜索；通过 $derived 自动触发（store.hits 是 $derived.by）。
  // 计数：有 query 时才显示（无 query 时显示空白避免"0 / 0"这类误导）。
  let countText = $derived.by(() => {
    if (searchStore.regexInvalid) return "正则无效";
    if (!searchStore.query.trim()) return "";
    const total = searchStore.hitCount;
    if (total === 0) return "无结果";
    return `${searchStore.validActiveIndex + 1} / ${total}`;
  });

  let hasCount = $derived(countText.length > 0);
  let countIsError = $derived(
    searchStore.regexInvalid ||
      (searchStore.query.trim().length > 0 && searchStore.hitCount === 0),
  );
</script>

<div
  class="absolute inset-0 z-40 flex items-center gap-2 bg-card/95 px-4 backdrop-blur-sm sm:px-6"
  role="dialog"
  aria-label="搜索对话内容"
>
  <!-- 搜索输入区（含 icon + input + 计数） -->
  <div
    class="flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-border/60 bg-background/70 px-2.5 py-0.5 transition-colors focus-within:border-primary/60 focus-within:ring-1 focus-within:ring-primary/20"
  >
    <IconSearch size={14} stroke={1.5} class="shrink-0 text-muted-foreground" />
    <input
      bind:this={inputEl}
      id="search-input"
      type="text"
      value={searchStore.query}
      oninput={handleInput}
      onkeydown={handleKeydown}
      placeholder="搜索消息与思考内容…"
      aria-label="搜索输入"
      spellcheck={false}
      autocomplete="off"
      autocapitalize="off"
      class="h-7 min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
    />
    {#if hasCount}
      <span
        class="shrink-0 text-[11px] tabular-nums transition-colors {countIsError
          ? 'text-destructive'
          : 'text-muted-foreground'}"
        aria-live="polite"
      >
        {countText}
      </span>
    {/if}
  </div>

  <!-- 上一处 / 下一处 -->
  <div class="flex items-center gap-0.5">
    <button
      type="button"
      onclick={() => searchStore.prev()}
      disabled={searchStore.hitCount === 0}
      title="上一处（Shift+Enter）"
      aria-label="上一处"
      class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
    >
      <IconChevronUp size={14} stroke={1.5} />
    </button>
    <button
      type="button"
      onclick={() => searchStore.next()}
      disabled={searchStore.hitCount === 0}
      title="下一处（Enter）"
      aria-label="下一处"
      class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40"
    >
      <IconChevronDown size={14} stroke={1.5} />
    </button>
  </div>

  <!-- 竖线分隔：把"导航"与"选项"分开 -->
  <div class="mx-1 h-4 w-px shrink-0 bg-border" aria-hidden="true"></div>

  <!-- 五枚选项 toggle -->
  <div class="flex items-center gap-0.5">
    <button
      type="button"
      onclick={() => (searchStore.caseSensitive = !searchStore.caseSensitive)}
      aria-pressed={searchStore.caseSensitive}
      title="大小写敏感"
      aria-label="大小写敏感"
      class="flex size-7 items-center justify-center rounded-md transition-colors {searchStore.caseSensitive
        ? 'bg-primary/15 text-primary'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
    >
      <IconLetterCase size={14} stroke={1.5} />
    </button>
    <button
      type="button"
      onclick={() => (searchStore.wholeWord = !searchStore.wholeWord)}
      aria-pressed={searchStore.wholeWord}
      title="全字匹配（只匹配被标点或空白包围的完整词）"
      aria-label="全字匹配"
      class="flex size-7 items-center justify-center rounded-md transition-colors {searchStore.wholeWord
        ? 'bg-primary/15 text-primary'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
    >
      <IconAbc size={14} stroke={1.5} />
    </button>
    <button
      type="button"
      onclick={() => (searchStore.useRegex = !searchStore.useRegex)}
      aria-pressed={searchStore.useRegex}
      title="正则表达式"
      aria-label="正则表达式"
      class="flex size-7 items-center justify-center rounded-md transition-colors {searchStore.useRegex
        ? 'bg-primary/15 text-primary'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
    >
      <IconRegex size={14} stroke={1.5} />
    </button>
    <button
      type="button"
      onclick={() => (searchStore.includeTraces = !searchStore.includeTraces)}
      aria-pressed={searchStore.includeTraces}
      title="同时搜索思考内容（trace detail）"
      aria-label="同时搜索思考内容"
      class="flex size-7 items-center justify-center rounded-md transition-colors {searchStore.includeTraces
        ? 'bg-primary/15 text-primary'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
    >
      <IconTerminal2 size={14} stroke={1.5} />
    </button>
    <!-- 新增：用户消息搜索开关（默认不搜，与 includeTraces 并列独立） -->
    <button
      type="button"
      onclick={() =>
        (searchStore.includeUserMessages = !searchStore.includeUserMessages)}
      aria-pressed={searchStore.includeUserMessages}
      title="同时搜索用户消息（默认关闭）"
      aria-label="同时搜索用户消息"
      class="flex size-7 items-center justify-center rounded-md transition-colors {searchStore.includeUserMessages
        ? 'bg-primary/15 text-primary'
        : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
    >
      <IconUser size={14} stroke={1.5} />
    </button>
  </div>

  <!-- 竖线分隔：选项与"关闭" -->
  <div class="mx-1 h-4 w-px shrink-0 bg-border" aria-hidden="true"></div>

  <!-- 关闭（×）：完全 reset + close -->
  <button
    type="button"
    onclick={handleClose}
    title="关闭搜索（Esc）"
    aria-label="关闭搜索"
    class="flex size-7 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
  >
    <IconX size={14} stroke={1.5} />
  </button>
</div>

<style>
  /*
    advanced-mark.js 在 DOM 里生成的 <mark> 元素通过 `.search-highlight` 类被标记。
    `:global(...)` 穿透 Svelte 作用域样式。

    两级视觉：
      · `.search-highlight`        —— 所有命中的普通高亮（amber-400 @ 70%）
      · `.search-highlight-active` —— 当前命中（next/prev 指向的那一个），加 amber-500
        深底 + outline 描边，双主题一眼可辨。

    ⚠ 请注意：**没有 transition**。
      - 高亮语义是"瞬时的"（搜索命中、导航切换），不需要 120ms 的"渐现"；
      - 之前的 `transition: background-color 120ms ease-out;` 会让滚动时虚拟库
        重建 <mark> 元素的过程带上"半透明→实色"的 120ms 过渡帧 → 视觉上就是
        用户反馈的"滚动时一点闪";
      - 去掉后 mark 的"从无到有"、"非 active → active"全部一刀切瞬时切换，干脆利落。
  */
  :global(mark.search-highlight) {
    background-color: rgb(250 204 21 / 0.7);
    color: #1a1a1a;
    padding: 0;
    border-radius: 2px;
  }
  :global(mark.search-highlight:hover) {
    background-color: rgb(253 224 71 / 0.95);
  }
  :global(mark.search-highlight.search-highlight-active) {
    background-color: rgb(249 115 22 / 0.95);
    color: #1a1a1a;
    outline: 2px solid rgb(234 88 12 / 1);
    outline-offset: 1px;
    border-radius: 2px;
  }
</style>
