<!-- $lib/components/markdown/ext/CodeBlock.svelte -->
<!--
  功能概览：
  1. 流式输出期间（本块未拿到完整代码）默认禁用复制按钮；
     "是否完成"以「本代码块围栏是否闭合」为准，而不是整条消息是否结束。
  2. raw 缺失（库未按预期透传 token）→ 按"已完成"处理，直接可复制。
  3. 兜底：鼠标悬停在代码块（或浮动工具栏）上、且按住 Ctrl / ⌘ 时，无条件
     开放复制（即使能证明本块围栏尚未闭合）。
  4. 不再依赖 position:sticky 的 header。header 待在文档流里；当 header 滚出
     滚动容器的可见区域顶部、而代码块仍有足够可见区域时，在视口坐标系下浮动
     显示一个等价工具栏。一旦代码块完全离开可见区域或可见区域过小，浮动工具栏
     整体卸载。
  5. 浮动出现 = header 消失 = 代码块顶部一定在可见区域上方，因此"滚动到上方"
     永远有意义 —— 直接无条件显示。
     "滚动到下方"是否可用只需看 `rect.bottom > vpBottom + tolerance`
     （该条件已隐含"代码块够长"）。
     浮动工具栏按钮顺序（左→右）：[滚动到上方] [滚动到下方] [复制]。
     header 按钮顺序（左→右）：[收起] [滚动到下方] [复制]。
     - "滚动到下方"在 header 与浮动工具栏里都有，位置都在「复制」左侧，
       布局一致、肌肉记忆一致；到底时**禁用而非卸载**，保持布局稳定、可预期。
     - "滚动到上方"只在浮动工具栏内显示：header 可见时代码块顶部就在可见
       区域，无需"滚到上方"；浮动出现 = header 消失 = 顶部在上方，才有意义。
  注意事项：
  - 外层容器含 `contain:[layout_style]`，会为 `position: fixed` 后代创建新的
    包含块。因此浮动工具栏必须渲染在容器外（同级 siblings），并通过 $effect
    挂到 document.body，彻底摆脱祖先 transform / contain 对 fixed 的劫持。
  - "可见区域"参照系 = **最近的滚动祖先的 padding-box**（不是视口）。
    chat 通常在内部滚动容器里（不占满视口），若用视口做参照，工具栏的
    vpTop/vpBottom 会和用户实际看到的"chat 可见区域"错位。
  - 滚动监听使用 capture 阶段以捕获任意滚动容器的滚动，不依赖 chat / 任何
    具体上下游。
  - "本块是否闭合"依赖 code token 的 `raw`（含首尾围栏）。
  - a11y：带 pointerenter/leave 的静态元素必须携带 role，否则触发
    a11y_no_static_element_interactions；这里用 role="group"。
  - a11y：浮动工具栏是容器的 sibling，它的 focusin 不会冒泡到容器上的
    onfocusin；因此浮动工具栏单独维护 `focusInToolbar` 状态，一并参与
    forceAvailable 判定。
  - a11y：floatingVisible 时 header 内按钮设置 tabindex=-1，避免同一组
    操作在 Tab 序里出现两次。
-->

<script module lang="ts">
  /**
   * 判定围栏代码块是否已经闭合。
   *
   * 依据（CommonMark）：
   *   - 起始围栏：可选 ≤3 空格缩进 / 多级 blockquote `>` 前缀，≥3 个 ` 或 ~；
   *   - 闭合围栏：必须独占一行、同一字符、长度 ≥ 起始围栏、且其余只允许空白。
   *
   * 返回值三态：
   *   true  → 明确已闭合           （本块已完成）
   *   false → 明确未闭合           （跟随文档级 streaming 上界）
   *   null  → 无法判断             （raw 缺失 / 起始围栏无法解析等）
   *
   * 对 null 的处理由调用方决定；本组件选择「未知视为已完成」。
   */
  function isFenceClosed(
    raw: string | undefined,
    codeBlockStyle?: string,
  ): boolean | null {
    if (!raw) return null;

    if (codeBlockStyle === "indented") return true;

    const startMatch =
      /^(?:[ \t]*(?:>[ \t]?)*)?(`{3,}|~{3,})[^\n]*(?:\n|$)/.exec(raw);
    if (!startMatch) return null;

    const fence = startMatch[1]!;
    const fenceChar = fence[0]!;
    const fenceLen = fence.length;
    const startLineEnd = startMatch[0].length;

    if (startLineEnd >= raw.length) return false;

    const trimmed = raw.trimEnd();
    if (trimmed.length <= startLineEnd) return false;

    const lastNL = trimmed.lastIndexOf("\n");
    if (lastNL < startLineEnd - 1) return false;

    const lastLine = trimmed
      .slice(lastNL + 1)
      .replace(/^[ \t]*(?:>[ \t]?)*/, "")
      .trim();

    if (lastLine.length < fenceLen) return false;
    for (const ch of lastLine) {
      if (ch !== fenceChar) return false;
    }
    return true;
  }
</script>

<script lang="ts">
  /* eslint-disable svelte/no-at-html-tags */
  import {
    MARKDOWN_STREAMING_KEY,
    type MarkdownStreamingState,
  } from "$lib/components/markdown/type";
  import { BorderBeam } from "$lib/components/ui/border-beam";
  import { configStore } from "$lib/store/config.svelte";
  import { getCodeHighlighter } from "@humanspeak/svelte-markdown/extensions/highlight";
  import {
    IconArrowDown,
    IconArrowUp,
    IconCheck,
    IconChevronDown,
    IconChevronUp,
    IconCopy,
  } from "@tabler/icons-svelte";
  import { getContext } from "svelte";

  let {
    code = "",
    text = "",
    value = "",
    lang = "",
    language = "",
    raw = "",
    codeBlockStyle = undefined,
    streaming: streamingProp = undefined,
    ..._rest
  }: {
    code?: string;
    text?: string;
    value?: string;
    lang?: string;
    language?: string;
    raw?: string;
    codeBlockStyle?: string;
    streaming?: boolean;
    [key: string]: unknown;
  } = $props();

  // ── 流式状态：Context 优先，prop 兜底 ────────────────────
  const streamingCtx = getContext<MarkdownStreamingState | undefined>(
    MARKDOWN_STREAMING_KEY,
  );

  const headerIconBtn =
    "inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50";

  // disabled 按钮：仍遵守"移开即消失"；仅在 group hover / focus-within 时显示 30%，
  // 给出"存在但不可用"的反馈。
  // 关键：不能用无条件的 disabled:opacity-30 —— 它会覆盖基础 opacity-0，
  // 导致按钮在未 hover 时也常驻 30%（这正是"滚动到最下移开还在"的根因）。
  const headerIconBtnDisabled =
    "disabled:cursor-not-allowed disabled:group-hover:opacity-30 disabled:group-focus-within:opacity-30 disabled:hover:bg-transparent disabled:hover:text-muted-foreground";

  // 浮动工具栏按钮：统一 transition（含 opacity），禁用态有明确视觉反馈。
  // 注意：disabled 属性切换会触发 :disabled 伪类变化，进而触发 opacity 过渡。
  const floatIconBtn =
    "inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-[opacity,color,background-color] duration-200 hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-muted-foreground";

  let documentStreaming = $derived(
    streamingCtx?.documentStreaming ?? streamingProp ?? false,
  );
  let fenceClosedKnown = $derived(isFenceClosed(raw, codeBlockStyle));
  let fenceClosed: boolean = $derived(fenceClosedKnown ?? true);
  let streaming: boolean = $derived(documentStreaming && !fenceClosed);

  let source = $derived(code || text || value || "");
  let langName = $derived(lang || language || "");

  let copied = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  // ── 折叠状态 ─────────────────────────────────────────────
  let userCollapsed = $state<boolean | undefined>(undefined);
  let lineCount = $derived(source ? source.split("\n").length : 0);
  let autoCollapsed: boolean = $derived(
    configStore.markdownAutoCollapseCode > 0 &&
      lineCount > configStore.markdownAutoCollapseCode,
  );
  let isCollapsed: boolean = $derived(userCollapsed ?? autoCollapsed);

  const fallbackPreClass =
    "m-0 overflow-x-auto bg-muted p-4 font-mono text-sm text-foreground";

  let htmlMarkup = $derived.by(() => {
    if (!source) return "";
    const fallback = `<pre class="${fallbackPreClass}"><code>${escapeHtml(source)}</code></pre>`;
    const highlighter = getCodeHighlighter();
    if (!highlighter) return fallback;
    try {
      return highlighter.highlight(source, langName);
    } catch {
      return fallback;
    }
  });

  let copyText = $derived(source.trimEnd());

  // ── 鼠标悬停 / 修饰键交叉状态 ────────────────────────────
  let hoveringCode = $state(false);
  let hoveringFloat = $state(false);
  let focusWithin = $state(false);
  let focusInToolbar = $state(false);
  let modifierHeld = $state(false);

  let hovering = $derived(hoveringCode || hoveringFloat);
  let forceAvailable = $derived(
    modifierHeld && (hovering || focusWithin || focusInToolbar),
  );

  // ── 复制能力判定 ────────────────────────────────────────
  let baseDisabled = $derived(!source || streaming);
  let copyDisabled = $derived(baseDisabled && !forceAvailable);

  let copyTooltip = $derived.by(() => {
    if (!source) return "无代码可复制";
    if (copied) return "已复制";
    if (streaming) {
      if (forceAvailable) return "复制代码（强制，本块仍在流式）";
      return "流式输出中，按住 Ctrl / ⌘ 可强制复制";
    }
    if (documentStreaming) return "复制代码（本块已可用）";
    return "复制代码";
  });

  async function handleCopy() {
    if (copyDisabled) return;
    try {
      await navigator.clipboard.writeText(copyText);
      copied = true;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        copied = false;
        timer = null;
      }, 2000);
    } catch {
      // 剪贴板不可用时静默失败
    }
  }

  function toggleCollapse() {
    userCollapsed = !isCollapsed;
  }

  function escapeHtml(s: string) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // ── DOM 引用 ────────────────────────────────────────────
  let container = $state<HTMLDivElement>();
  let headerEl = $state<HTMLDivElement>();
  let floatHost = $state<HTMLDivElement>();

  // ── 浮动工具栏 / 方向性滚动可用性状态 ────────────────
  // floatingVisible  : header 已滚出可见区域顶部、而代码块仍任意可见
  // showScrollBottom : 代码块底部是否还在可见区域下方
  //                    （该条件已隐含"代码块够长"）
  //                    header 内的「滚动到下方」与浮动工具栏共用此状态。
  // floatingTop/Right: 浮动工具栏在视口坐标系下的位置
  //
  // 注：无 isLong / showScrollTop 状态 —— 浮动出现 = header 消失
  // = 代码块顶部一定在可见区域上方，"滚动到上方"永远有意义，直接无条件显示。
  let showScrollBottom = $state(false);
  let floatingVisible = $state(false);
  let floatingTop = $state(0);
  let floatingRight = $state(0);

  const FLOATING_MARGIN = 12;
  const FLOATING_BUTTON_HEIGHT = 40;
  const MIN_VISIBLE_FOR_FLOAT = 60;
  const SCROLL_EDGE_TOLERANCE = 8;

  /**
   * 找最近的滚动祖先作为"可见区域"参照。
   *
   * 为什么要这一步：
   *   - chat 消息列表通常是内部滚动容器（overflow-y: auto），它不一定占满视口
   *     （上方可能有顶栏、下方可能有输入框）；
   *   - `getBoundingClientRect()` 返回的 rect 是相对**视口**的，但用户感知的
   *     "chat 可见区域"是**滚动容器**的可见区域；
   *   - 若直接用视口做参照，代码块 header 滚出视口顶部时才触发 float，而
   *     此时它其实还在滚动容器里可见 —— 工具栏会被夹到视口顶部（可能是顶栏
   *     的位置），看起来"飘到了最上方"。
   *
   * 排除 body / documentElement：页面级滚动场景仍用 window，行为不变。
   */
  function findScrollContainer(
    el: HTMLElement | undefined,
  ): HTMLElement | null {
    if (typeof document === "undefined") return null;
    let cur: HTMLElement | null = el?.parentElement ?? null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = getComputedStyle(cur);
      const ov = style.overflowY;
      if (ov === "auto" || ov === "scroll" || ov === "overlay") {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  // ── 滚动容器缓存 ────────────────────────────────────
  // 目的：避免每帧遍历祖先链找滚动容器、避免每帧读 getComputedStyle。
  // 策略：
  //   - findScrollContainer 结果缓存到 cachedScrollEl
  //   - padding + border 缓存到 cachedScrollInset
  //   - 仅当 cachedScrollEl 断开连接（isConnected = false）时重算
  //   - resize / effect 依赖变化时显式失效
  let cachedScrollEl: HTMLElement | null = null;
  let cachedScrollInset = { top: 0, bottom: 0, right: 0 };

  function getScrollElAndInset(): {
    el: HTMLElement | null;
    inset: { top: number; bottom: number; right: number };
  } {
    if (cachedScrollEl?.isConnected) {
      return { el: cachedScrollEl, inset: cachedScrollInset };
    }
    const el = findScrollContainer(container);
    if (!el) {
      cachedScrollEl = null;
      cachedScrollInset = { top: 0, bottom: 0, right: 0 };
      return { el: null, inset: cachedScrollInset };
    }
    const style = getComputedStyle(el);
    const pt = parseFloat(style.paddingTop) || 0;
    const pb = parseFloat(style.paddingBottom) || 0;
    const pr = parseFloat(style.paddingRight) || 0;
    const bt = parseFloat(style.borderTopWidth) || 0;
    const bb = parseFloat(style.borderBottomWidth) || 0;
    const br = parseFloat(style.borderRightWidth) || 0;
    cachedScrollEl = el;
    cachedScrollInset = {
      top: pt + bt,
      bottom: pb + bb,
      right: pr + br,
    };
    return { el, inset: cachedScrollInset };
  }

  let rafId: number | undefined;
  function scheduleUpdate() {
    if (typeof window === "undefined") return;
    if (rafId !== undefined) return;
    rafId = requestAnimationFrame(() => {
      rafId = undefined;
      updatePosition();
    });
  }

  function updatePosition() {
    if (typeof window === "undefined") return;
    const el = container;
    if (!el) {
      showScrollBottom = false;
      floatingVisible = false;
      return;
    }

    const rect = el.getBoundingClientRect();

    // 可见区域参照系 = 最近的滚动祖先的 padding-box（border-box 减 padding
    // 和 border），找不到则退回视口。
    const { el: scrollEl, inset } = getScrollElAndInset();
    const scrollRect = scrollEl?.getBoundingClientRect();

    const vpTop = scrollRect ? scrollRect.top + inset.top : 0;
    const vpBottom = scrollRect
      ? scrollRect.bottom - inset.bottom
      : window.innerHeight;
    const vpRight = scrollRect
      ? scrollRect.right - inset.right
      : window.innerWidth;

    // "滚动到下方"是否可用：代码块底部是否还在可见区域下方。
    // 不需要 isLong 判断 —— 该条件本身已隐含"代码块够长"。
    // header 内的「滚动到下方」与浮动工具栏共用此状态。
    showScrollBottom = rect.bottom > vpBottom + SCROLL_EDGE_TOLERANCE;

    const headerRect = headerEl?.getBoundingClientRect();
    const headerBottom = headerRect?.bottom ?? rect.top;
    const headerHidden = headerBottom <= vpTop;
    const anyVisible = rect.bottom > vpTop && rect.top < vpBottom;

    if (!headerHidden || !anyVisible) {
      floatingVisible = false;
      return;
    }

    const codeVisibleTop = Math.max(rect.top, vpTop);
    const codeVisibleBottom = Math.min(rect.bottom, vpBottom);
    const visibleHeight = codeVisibleBottom - codeVisibleTop;

    if (visibleHeight < MIN_VISIBLE_FOR_FLOAT) {
      floatingVisible = false;
      return;
    }

    const desiredTop = vpTop + FLOATING_MARGIN;
    const minTop = codeVisibleTop + FLOATING_MARGIN;
    const maxTop = codeVisibleBottom - FLOATING_MARGIN - FLOATING_BUTTON_HEIGHT;
    floatingTop = Math.max(minTop, Math.min(desiredTop, maxTop));

    // toolbar 右边缘：紧贴代码块右边缘（内缩 FLOATING_MARGIN），
    // 但不超出滚动容器可见区域（vpRight）。
    // floatingRight 是相对视口右侧的距离。
    const targetRightEdge = Math.min(rect.right, vpRight) - FLOATING_MARGIN;
    floatingRight = Math.max(
      FLOATING_MARGIN,
      window.innerWidth - targetRightEdge,
    );

    floatingVisible = true;
  }

  // ── 滚动到代码块开头 / 结尾 ─────────────────────────────
  function scrollToTop() {
    container?.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function scrollToBottom() {
    container?.scrollIntoView({ behavior: "smooth", block: "end" });
  }

  // ── 监听 + 观测 ─────────────────────────────────────────
  $effect(() => {
    if (typeof window === "undefined") return;

    const el = container;
    void headerEl;
    void isCollapsed;

    // container / headerEl / isCollapsed 变化 → 缓存失效
    cachedScrollEl = null;

    const onScroll = () => {
      scheduleUpdate();
    };
    const onResize = () => {
      // 缓存失效：resize 后 padding / border 可能变化（响应式布局）
      cachedScrollEl = null;
      scheduleUpdate();
    };

    window.addEventListener("scroll", onScroll, {
      capture: true,
      passive: true,
    });
    window.addEventListener("resize", onResize, { passive: true });

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined" && el) {
      ro = new ResizeObserver(() => scheduleUpdate());
      ro.observe(el);
    }

    scheduleUpdate();

    return () => {
      window.removeEventListener("scroll", onScroll, {
        capture: true,
      } as EventListenerOptions);
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
      if (rafId !== undefined) {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
    };
  });

  // ── 把浮动工具栏挂到 document.body ──────────────────
  // 目的：摆脱任何祖先的 transform / filter / will-change / contain
  // 对 position:fixed 的劫持。仅靠"渲染在容器外"只能逃过外层容器的
  // contain，逃不过更上层 message 容器 / 虚拟滚动容器的 transform。
  $effect(() => {
    if (typeof document === "undefined") return;
    const el = floatHost;
    if (!el) return;

    if (el.parentElement !== document.body) {
      document.body.appendChild(el);
    }

    return () => {
      el.remove();
    };
  });

  // ── 全局修饰键监听（Ctrl / ⌘）─────────────────────────
  $effect(() => {
    if (typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey) modifierHeld = true;
    };
    const onKeyUp = (e: KeyboardEvent) => {
      modifierHeld = e.ctrlKey || e.metaKey;
    };
    const onBlur = () => {
      modifierHeld = false;
    };
    window.addEventListener("keydown", onKeyDown, { passive: true });
    window.addEventListener("keyup", onKeyUp, { passive: true });
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  });

  // ── 浮动工具栏卸载时重置 hover / focus 状态 ────────────
  $effect(() => {
    if (!floatingVisible) {
      hoveringFloat = false;
      focusInToolbar = false;
    }
  });

  // ── 复制计时器清理（卸载时）───────────────────────────
  $effect(() => {
    return () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
  });
</script>

<!--
  外层容器：
  - `contain:[layout_style]` 会为 fixed 后代创建新的包含块，
    所以浮动工具栏必须渲染在容器外（本项目已通过 sibling + body 双重保险）。
  - pointerenter / pointerleave 用于 hover 判断（配合 Ctrl 强制复制）。
  - a11y：带 pointerenter/leave 的静态元素必须携带 role。
-->
<div
  bind:this={container}
  onpointerenter={() => (hoveringCode = true)}
  onpointerleave={() => (hoveringCode = false)}
  onfocusin={() => (focusWithin = true)}
  onfocusout={() => (focusWithin = false)}
  role="group"
  aria-label={langName ? `${langName} 代码块` : "代码块"}
  class="group relative w-full overflow-clip rounded-xl border border-border/50 bg-card shadow-sm contain-[layout_style]"
>
  <BorderBeam
    size={1}
    duration={10}
    color="var(--primary)"
    class="z-20 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-within:opacity-100"
  />

  <!--
    header：普通文档流元素。
    按钮顺序（左→右）：[收起] [滚动到下方] [复制]。
    - 「滚动到下方」与浮动工具栏的「下」按钮对应（都在「复制」左侧），
      布局一致、肌肉记忆一致；代码块底部已在可见区域内时禁用。
    - 「滚动到上方」只在浮动工具栏内显示：header 可见时顶部就在可见区域，
      无需"滚到上方"；浮动出现 = header 消失 = 顶部在上方，才有意义。
  -->
  <div
    bind:this={headerEl}
    class="flex items-center justify-between gap-2 border-b border-border/50 bg-card px-3 py-2"
  >
    <span class="font-mono text-xs lowercase text-muted-foreground">
      {langName || ""}
    </span>

    <div class="flex items-center gap-0.5">
      <button
        type="button"
        onclick={toggleCollapse}
        aria-label={isCollapsed ? "展开代码" : "收起代码"}
        title={isCollapsed ? "展开代码" : "收起代码"}
        tabindex={floatingVisible ? -1 : undefined}
        class={headerIconBtn}
      >
        {#if isCollapsed}
          <IconChevronDown size={14} stroke={1.5} />
        {:else}
          <IconChevronUp size={14} stroke={1.5} />
        {/if}
      </button>

      <!-- 滚动到下方：与浮动工具栏的「下」位置对齐（复制左侧），到底时禁用 -->
      <button
        type="button"
        onclick={scrollToBottom}
        disabled={!showScrollBottom}
        aria-label={showScrollBottom ? "滚动至代码块结尾" : "已到代码块结尾"}
        title={showScrollBottom ? "滚动至代码块结尾" : "已到代码块结尾"}
        tabindex={floatingVisible ? -1 : undefined}
        class="{headerIconBtn} {headerIconBtnDisabled}"
      >
        <IconArrowDown size={14} stroke={1.5} />
      </button>

      <button
        type="button"
        onclick={handleCopy}
        disabled={copyDisabled}
        aria-label={copyTooltip}
        title={copyTooltip}
        tabindex={floatingVisible ? -1 : undefined}
        class="{headerIconBtn} disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-muted-foreground"
      >
        {#if copied}
          <IconCheck size={14} stroke={1.5} />
        {:else}
          <IconCopy size={14} stroke={1.5} />
        {/if}
      </button>
    </div>
  </div>

  {#if !isCollapsed}
    <div class="[&_pre]:m-0 [&_pre]:overflow-x-auto [&_pre]:p-4">
      {#if htmlMarkup}
        {@html htmlMarkup}
      {:else}
        <pre class={fallbackPreClass}><code>{source}</code></pre>
      {/if}
    </div>
  {/if}
</div>

<!--
  浮动工具栏：sticky header 的替代方案。
  - 渲染在 container 同级（escape 外层容器的 contain）；
  - 通过 $effect 挂到 document.body（escape 更上层祖先的 transform/contain）。
  - "可见区域"参照系 = 最近的滚动祖先的 padding-box。
  - 按钮顺序（左→右）：[滚动到上方（固定）] [滚动到下方（禁用而非卸载）] [复制]
    - 滚动到上方：浮动出现 = header 消失 = 顶部一定在可见区域上方，无条件可用
    - 滚动到下方：代码块底部还在可见区域下方时可用；到底时**禁用**（保持
      布局稳定），通过 opacity-30 + cursor-not-allowed 给出明确视觉反馈，
      并带 duration-200 过渡动画。与 header 内的「滚动到下方」共用同一状态，
      位置也在「复制」左侧，两处布局一致。
    - 复制：始终渲染，禁用逻辑与 header 一致
  z-index 用 z-100，覆盖多数 UI 库的 toast/dialog 层。
-->
{#if floatingVisible}
  <div
    bind:this={floatHost}
    data-codeblock-float-host
    class="pointer-events-none fixed z-100"
    style:top={`${floatingTop}px`}
    style:right={`${floatingRight}px`}
  >
    <div
      class="pointer-events-auto flex items-center gap-0.5 rounded-lg border border-border/50 bg-popover/95 p-1 shadow-lg backdrop-blur-sm"
      onpointerenter={() => (hoveringFloat = true)}
      onpointerleave={() => (hoveringFloat = false)}
      onfocusin={() => (focusInToolbar = true)}
      onfocusout={() => (focusInToolbar = false)}
      role="group"
      aria-label="代码块操作"
    >
      <!-- 滚动到上方：左侧，固定显示（浮动出现即 header 已消失） -->
      <button
        type="button"
        onclick={scrollToTop}
        aria-label="滚动至代码块开头"
        title="滚动至代码块开头"
        class={floatIconBtn}
      >
        <IconArrowUp size={14} stroke={1.5} />
      </button>

      <!--
        滚动到下方：中间，**始终渲染**。
        到底时用 disabled 而非卸载 —— 保持按钮位置稳定，符合直觉；
        禁用态通过 opacity + cursor + 无 hover 反馈 + 过渡动画给出明确视觉信号。
      -->
      <button
        type="button"
        onclick={scrollToBottom}
        disabled={!showScrollBottom}
        aria-label={showScrollBottom ? "滚动至代码块结尾" : "已到代码块结尾"}
        title={showScrollBottom ? "滚动至代码块结尾" : "已到代码块结尾"}
        class={floatIconBtn}
      >
        <IconArrowDown size={14} stroke={1.5} />
      </button>

      <!-- 复制：右侧 -->
      <button
        type="button"
        onclick={handleCopy}
        disabled={copyDisabled}
        aria-label={copyTooltip}
        title={copyTooltip}
        class={floatIconBtn}
      >
        {#if copied}
          <IconCheck size={14} stroke={1.5} />
        {:else}
          <IconCopy size={14} stroke={1.5} />
        {/if}
      </button>
    </div>
  </div>
{/if}
