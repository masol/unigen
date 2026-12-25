<!-- packages/renderer/src/route/page/fallback/workbench/ChatMessageList.svelte -->
<!-- 消息列表：虚拟滚动 + 自动跟随底部 + DOM 测量式 scrollspy + 比例兜底 + 右下角"回到底部"按钮 -->
<!--
  命令显隐说明：
  - 全局过滤结果集中在 `visibleMessages`，它是渲染 / 虚拟列表 / minimap /
    scrollspy / 复制当前消息 的唯一消息来源；
  - 过滤只基于 messageStore.commandsVisible 与 message.mode === "cmd"，
    不改变原始数据；commandsVisible 恢复后立即重新计算。

  搜索高亮：
  - 外层 div 挂 `use:searchHighlight`（每 renderMessage 一份）；
  - action 消费 searchStore 的 query/options，并对本消息内已渲染的
    `[data-search-content]` 与 `[data-search-trace-detail]` 执行 advanced-mark.js；
  - 数据层的"命中列表"由 search.svelte.ts 在真源（messageStore.messages）上
    算出来，与 DOM 解耦 —— 避免虚拟滚动 / 折叠导致漏算或漏亮。
-->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import type { ChatMessage } from "$lib/store/local/chat.types";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { buildMessageTranscript } from "$lib/store/local/msg/transcript";
  import autoAnimate from "@formkit/auto-animate";
  import SvelteVirtualChat from "@humanspeak/svelte-virtual-chat";
  import { IconArrowDown, IconArrowUp } from "@tabler/icons-svelte";
  import { tick } from "svelte";
  import { fade } from "svelte/transition";
  import MessageMinimap from "./MessageMinimap.svelte";
  import AssistantMessage from "./messages/AssistantMessage.svelte";
  import EmptyState from "./messages/EmptyState.svelte";
  import UserMessage from "./messages/UserMessage.svelte";
  import { searchHighlight } from "./search/search-highlight.svelte";

  let chat: ReturnType<typeof SvelteVirtualChat> | undefined = $state();
  let wrapperEl = $state<HTMLElement>();
  let following = $state(true);
  let prevCount = 0;

  // ── Scrollspy 原始量（getDebugInfo 用于回底按钮判断 + 比例兜底）──────
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let totalHeight = $state(0);

  // ── DOM 测量 activeId（主路径）──────────────────────────
  let measuredActiveId = $state<string | undefined>(undefined);

  /** 中心锚点消息 id；只有它是长消息（DOM 高度 > 一屏）时才展示边缘跳转按钮。 */
  let longMessageId = $state<string | undefined>(undefined);

  /** 头/尾按钮可见性：true 表示"对应边界尚未进入视口"，需要展示按钮。 */
  let edgeTopVisible = $state(false);
  let edgeBottomVisible = $state(false);

  /** 边缘容差：消息头/尾部需要"明确"出画/入画才切换按钮可见性。 */
  const EDGE_EPSILON = 16;

  /**
   * scrollToMessageSettled 的等待上限（ms）。
   *
   * 因为要做"等高度稳定"的两帧判定，耗时略高于单纯等渲染，
   * 但正常场景仍 <= 200ms；此处上限用于兜底极端慢机器。
   */
  const SCROLL_SETTLE_TIMEOUT_MS = 2000;

  /** settle 期间 rAF 轮询上限（60fps 下约 120 帧）。 */
  const SCROLL_SETTLE_MAX_FRAMES = 120;

  /**
   * "高度稳定"判定所需连续相等帧数。
   * 2 帧足够：lib 内部 ResizeObserver 一帧后回填缓存，第二帧顶上来时
   * 我们按 DOMRect 测量已能拿到正确高度；若极端情况仍在变，会继续等。
   */
  const HEIGHT_STABLE_FRAMES = 2;

  /**
   * 全局过滤后的消息序列。
   *
   * 单点过滤：命令类消息（mode === "cmd"）在 commandsVisible === false
   * 时不进入渲染 / 虚拟列表 / minimap / scrollspy 的共识视图。
   *
   * 之所以集中在这里，是因为下列所有下游逻辑都必须以"用户可见"为口径：
   *   - SvelteVirtualChat 的 messages 参数；
   *   - onDebugInfo 里的 totalHeight / scrollTop / distanceFromBottom；
   *   - fallbackActiveId 的比例兜底；
   *   - nudgeViewportToRatio 的目标位置估算；
   *   - resolveActiveMessage 的"当前消息"选取。
   * 若散落在各处过滤，任一处遗漏都会导致"位置对不上 / 复制了看不见的消息"
   * 等难以定位的 bug。
   */
  let visibleMessages = $derived.by<ChatMessage[]>(() => {
    const list = messageStore.messages;
    if (messageStore.commandsVisible) return list;
    return list.filter((m) => m.mode !== "cmd");
  });

  // ── 比例兜底 activeId（DOM 测量不可用时使用）────────────
  let fallbackActiveId = $derived.by(() => {
    const msgs = visibleMessages;
    if (msgs.length === 0) return undefined;
    const total = msgs.length;

    const dist =
      totalHeight > 0 && viewportHeight > 0
        ? totalHeight - scrollTop - viewportHeight
        : 0;

    let idx: number;
    if (dist <= 28) {
      idx = total - 1;
    } else if (totalHeight > 0 && viewportHeight > 0) {
      const ratio = Math.min(1, (scrollTop + viewportHeight) / totalHeight);
      idx = Math.floor(ratio * total);
    } else {
      idx = 0;
    }
    idx = Math.max(0, Math.min(total - 1, idx));
    for (let i = idx; i >= 0; i--) {
      if ((msgs[i]?.content ?? "").trim().length > 0) return msgs[i].id;
    }
    return msgs[0]?.id;
  });

  let activeId = $derived(
    (measuredActiveId ?? fallbackActiveId) as string | undefined,
  );

  /**
   * 一次 DOM 扫描内计算三件事：
   * 1) measuredActiveId：scrollspy
   * 2) longMessageId：中心锚点 = 视口垂直中心下方的消息
   * 3) edgeTopVisible / edgeBottomVisible：该锚点头/尾是否已入视口
   */
  function measureActiveId() {
    const wrapper = wrapperEl;
    if (!wrapper) return;
    const viewport = wrapper.querySelector(
      ".chat-scroll",
    ) as HTMLElement | null;
    if (!viewport) return;

    const viewRect = viewport.getBoundingClientRect();
    const nodes = viewport.querySelectorAll<HTMLElement>("[data-message-id]");
    if (nodes.length === 0) return;

    let bestId: string | undefined;
    let bestTop = -Infinity;

    const centerY = viewRect.top + viewRect.height / 2;
    let anchorId: string | undefined;
    let anchorRect: DOMRect | null = null;
    let anchorDist = Infinity;

    for (const node of nodes) {
      const r = node.getBoundingClientRect();

      if (r.bottom > viewRect.top && r.top < viewRect.bottom) {
        if (r.top > bestTop) {
          bestTop = r.top;
          bestId = node.dataset.messageId;
        }
      }

      const dist =
        centerY < r.top
          ? r.top - centerY
          : centerY > r.bottom
            ? centerY - r.bottom
            : 0;

      if (dist <= anchorDist) {
        anchorDist = dist;
        anchorId = node.dataset.messageId;
        anchorRect = r;
      }
    }

    if (bestId) measuredActiveId = bestId;

    if (viewRect.height > 0) {
      if (
        anchorId &&
        anchorRect &&
        anchorRect.height > viewRect.height * 1.02
      ) {
        longMessageId = anchorId;
        edgeTopVisible = anchorRect.top < viewRect.top - EDGE_EPSILON;
        edgeBottomVisible = anchorRect.bottom > viewRect.bottom + EDGE_EPSILON;
      } else {
        longMessageId = undefined;
        edgeTopVisible = false;
        edgeBottomVisible = false;
      }
    }
  }

  $effect(() => {
    if (!chat) return;

    const runOnce = () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const api = chat as any;
        const info =
          typeof api?.getDebugInfo === "function" ? api.getDebugInfo() : null;
        if (info) {
          scrollTop = info.scrollTop;
          viewportHeight = info.viewportHeight;
          totalHeight = info.totalHeight;
          if (info.isFollowingBottom !== following) {
            following = info.isFollowingBottom;
          }
        }
      } catch {
        // 静默退化到纯 DOM 测量
      }
      measureActiveId();
    };

    runOnce();
    const id = setInterval(runOnce, 120);
    return () => clearInterval(id);
  });

  let msgSig = $derived.by(() => {
    const m = visibleMessages;
    const last = m[m.length - 1];
    return `${m.length}:${last?.id ?? ""}`;
  });
  $effect(() => {
    void msgSig;
    tick().then(measureActiveId);
  });

  let distanceFromBottom = $derived(
    Math.max(0, totalHeight - scrollTop - viewportHeight),
  );

  $effect(() => {
    const len = visibleMessages.length;
    const last = visibleMessages.at(-1);
    if (len > prevCount && last?.role === "user") {
      following = true;
      tick().then(() => chat?.scrollToBottom({ smooth: true }));
    }
    prevCount = len;
  });

  let showJumpButton = $derived(
    visibleMessages.length > 0 && !following && distanceFromBottom > 200,
  );

  let showMinimap = $derived.by(() => {
    const hasNonEmpty = visibleMessages.some(
      (m) => (m.content ?? "").trim().length > 0,
    );
    if (!hasNonEmpty) return false;
    if (viewportHeight <= 0 || totalHeight <= 0) return false;
    return totalHeight > viewportHeight * 1.05;
  });

  // ── 虚拟列表滚动辅助 ─────────────────────────────────

  /** 获取内层滚动容器（库把 overflow-y 放在 .chat-scroll 上）。 */
  function getViewport(): HTMLElement | null {
    if (!wrapperEl) return null;
    return wrapperEl.querySelector(".chat-scroll") as HTMLElement | null;
  }

  /** 目标消息是否已在 DOM 中渲染（虚拟窗口内）。 */
  function isMessageRendered(id: string): HTMLElement | null {
    const viewport = getViewport();
    if (!viewport) return null;
    const safeId =
      typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id;
    return viewport.querySelector(
      `[data-message-id="${safeId}"]`,
    ) as HTMLElement | null;
  }

  /**
   * 用估算位置把目标推进（或接近）渲染窗口。
   *
   * 之所以不用 chat.scrollToMessage 做这一步：库对未渲染消息只会"一算即跳"，
   * 对已渲染消息也可能基于"高度未测量完"的估算值去对位——都会导致
   * 我们看到的"停在中部 / 不到位"。
   */
  // function nudgeViewportToRatio(id: string) {
  //   const viewport = getViewport();
  //   const msgs = visibleMessages;
  //   if (!viewport || msgs.length === 0) return;

  //   const idx = msgs.findIndex((m) => m.id === id);
  //   if (idx < 0) return;

  //   const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
  //   if (maxTop === 0) return;

  //   const ratio = msgs.length > 1 ? idx / (msgs.length - 1) : 0;
  //   const target = Math.max(0, Math.min(maxTop, ratio * maxTop));

  //   viewport.scrollTo({ top: target, behavior: "auto" });
  // }

  function nextFrame(): Promise<void> {
    return new Promise((resolve) => {
      if (typeof requestAnimationFrame === "undefined") {
        resolve();
        return;
      }
      requestAnimationFrame(() => resolve());
    });
  }

  /**
   * 等目标元素的高度在连续若干帧内稳定（库已完成 measure）。
   *
   * 本轮改：不再在循环里"反复 nudgeViewportToRatio"——那种纠偏在虚拟窗口边缘
   * 会造成肉眼可见的"抖一下、弹回来"。改为：仅在**首次**发现目标丢失时
   * 用库自己的 `chat.scrollToMessage` 推一次（其内部走 height cache），
   * 之后不再重复误操作 —— 若仍丢失，等外层 timeout 后由返回 null 交由外层处理。
   */
  async function waitHeightStable(id: string): Promise<HTMLElement | null> {
    const start = Date.now();
    let lastHeight = -1;
    let stableCount = 0;
    let rescued = false;

    for (let i = 0; i < SCROLL_SETTLE_MAX_FRAMES; i++) {
      await nextFrame();
      const el = isMessageRendered(id);
      if (!el) {
        if (!rescued) {
          rescued = true;
          chat?.scrollToMessage(id, { smooth: false });
        }
        lastHeight = -1;
        stableCount = 0;
        continue;
      }
      const h = el.getBoundingClientRect().height;
      if (h > 0 && Math.abs(h - lastHeight) < 0.5) {
        stableCount += 1;
        if (stableCount >= HEIGHT_STABLE_FRAMES) return el;
      } else {
        stableCount = 0;
      }
      lastHeight = h;
      if (Date.now() - start > SCROLL_SETTLE_TIMEOUT_MS) return el;
    }
    return isMessageRendered(id);
  }

  /**
   * 确保目标渲染 + 高度稳定。
   *
   * 本轮改：用库自己的 `chat.scrollToMessage` 作为"进入视口"的 nudge，而不是
   * 本地 `nudgeViewportToRatio`（按 message 序号比例估算）—— 后者在
   * 「trace 展开后 message 高度剧变」或长 message 上估算极不准，反复纠偏导致
   * 视觉抖动。库内部有 height cache（ResizeObserver 更新），对比例的估算更准。
   *
   * 无多余 nudge（不再像之前那样"发现 not rendered 就再 nudge"），一次到位 +
   * 等 height stable 后再由 alignMessageTop 做精确对顶。
   */
  async function ensureMessageReady(id: string): Promise<HTMLElement | null> {
    const existing = isMessageRendered(id);
    if (!existing) {
      chat?.scrollToMessage(id, { smooth: false });
      await nextFrame();
    }
    return waitHeightStable(id);
  }

  /**
   * 精确定位到目标的顶部（与 scrollToMessageEdge 同构）。
   *
   * 这段逻辑是本文件"滚动到位"的唯一依据：
   * - 用 DOMRect 差算目标偏移（不再经过库的估算）；
   * - scrollTop = currentTop + (nodeRect.top - viewRect.top)，天然对顶；
   * - 用 scrollHeight - clientHeight 做 clamp，原生防越界。
   *
   * 一律 instant：本需求明确"到位优先，不保留 smooth"。
   */
  function alignMessageTop(id: string): boolean {
    const viewport = getViewport();
    const node = isMessageRendered(id);
    if (!viewport || !node) return false;

    const nodeRect = node.getBoundingClientRect();
    const viewRect = viewport.getBoundingClientRect();
    const currentTop = viewport.scrollTop;
    const target = currentTop + (nodeRect.top - viewRect.top);
    const maxTop = viewport.scrollHeight - viewport.clientHeight;

    viewport.scrollTo({
      top: Math.max(0, Math.min(target, maxTop)),
      behavior: "auto",
    });
    return true;
  }

  /**
   * 安全跳转到指定消息：确保渲染 + 高度稳定后，精确对顶。
   *
   * 关键改动（相对"先 nudge 再 chat.scrollToMessage"的旧逻辑）：
   * - 不再使用 chat.scrollToMessage —— 该函数在目标首帧未量好高度时
   *   会把消息对到中部，导致"一次点击不到位，二次才到位"。
   * - 现在 complete 依赖 DOMRect：节点已存在 + 高度稳定 → 对顶必然准确。
   * - 全程 instant，无中途被打断风险。
   */
  async function scrollToMessageSettled(id: string) {
    const el = await ensureMessageReady(id);
    if (!el) return; // 目标彻底不可达（例如被外部删除）

    // 落位后一帧再对齐：等 lib 框架内的边界收敛，避免偶发 ±1px 抖动。
    await nextFrame();
    alignMessageTop(id);
  }

  /**
   * 从 minimap 或全站搜索跳转到指定消息。主动脱离 follow-bottom。
   *
   * 本轮改为 async：内部 `scrollToMessageSettled` 本已 await 高度稳定，
   * 上位调用（Workbench.locateHit）需 `await` 后再做定位后处理（如居中）。
   * 对既有同步调用方（minimap.onSelect）视为 fire-and-forget，不影响行为。
   */
  export async function scrollToMessage(id: string): Promise<void> {
    if (!chat) return;
    following = false;
    await scrollToMessageSettled(id);
  }

  /**
   * 滚动到对话列表最底部。供 Workbench 全局快捷键调用。
   */
  export function jumpToBottom() {
    following = true;
    const smooth = !messageStore.isLoading;
    chat?.scrollToBottom({ smooth });
  }

  /**
   * 跳转到当前锚点消息的顶部 / 底部。
   *
   * 流式输出期间（isLoading），目标消息高度每帧都在变化，
   * "跳到本消息底部"的语义退化为"回到底部并继续跟随"。
   */
  async function scrollToMessageEdge(id: string, edge: "top" | "bottom") {
    if (edge === "bottom" && messageStore.isLoading) {
      jumpToBottom();
      return;
    }

    const el = await ensureMessageReady(id);
    if (!el) return;

    const viewport = getViewport();
    if (!viewport) return;

    const node = isMessageRendered(id);
    if (!node) return;

    following = false;

    const nodeRect = node.getBoundingClientRect();
    const viewRect = viewport.getBoundingClientRect();
    const currentTop = viewport.scrollTop;

    const delta =
      edge === "top"
        ? nodeRect.top - viewRect.top
        : nodeRect.bottom - viewRect.bottom;
    const target = currentTop + delta;
    const maxTop = viewport.scrollHeight - viewport.clientHeight;

    viewport.scrollTo({
      top: Math.max(0, Math.min(target, maxTop)),
      behavior: "auto",
    });
  }

  /**
   * 公开导出的滚动入口。仅当"当前中心锚点消息是长消息"时才生效。
   */
  export function scrollActiveTop(): void {
    if (!longMessageId) return;
    void scrollToMessageEdge(longMessageId, "top");
  }

  export function scrollActiveBottom(): void {
    if (!longMessageId) return;
    void scrollToMessageEdge(longMessageId, "bottom");
  }

  /**
   * 解析"当前视口中最相关的消息"。
   * 只在 visibleMessages 中查找 —— 命令隐藏时，复制快捷键也自然跳过被隐藏的消息。
   */
  function resolveActiveMessage(): ChatMessage | undefined {
    const id = measuredActiveId ?? fallbackActiveId;
    if (!id) return undefined;
    return visibleMessages.find((m) => m.id === id);
  }

  /**
   * 复制"当前活动消息"的正文。
   */
  export async function copyActiveMessage(): Promise<boolean> {
    const msg = resolveActiveMessage();
    if (!msg) return false;
    const content = msg.content ?? "";
    if (!content.trim()) return false;
    await navigator.clipboard.writeText(content);
    return true;
  }

  /**
   * 复制"当前活动消息"的完整 transcript。
   */
  export async function copyActiveAll(): Promise<boolean> {
    const msg = resolveActiveMessage();
    if (!msg) return false;
    const text = buildMessageTranscript(msg);
    await navigator.clipboard.writeText(text);
    return true;
  }

  /**
   * 让「当前命中 mark 元素」（`mark.search-highlight-active`）落在视口
   * **垂直中央**，并在**任意水平滚动容器**内也居中可见（trace / code block /
   * JSON、tree block 常带 overflow-x: auto 的水平滚动条）。
   *
   * 垂直：用 getBoundingClientRect 差算目标 scrollTop（已有算法）。
   * 水平：遍历从 mark 向上到 viewport 的所有祖先，凡 `overflow-x: auto|scroll`
   * 且 `scrollWidth > clientWidth` 的，把它滚到 mark 居中。**跳过** chat 的
   * 垂直滚动容器 viewport 自身（不改变其水平位置）。
   *
   * 返回 true ⇒ 已定位；false ⇒ 当前 DOM 无 active mark（trace 命中未展开 detail、
   * mark 尚未生成、或当前 active 已不属本 message —— 这些情况调用方 fall back）。
   */
  export function scrollToActiveMarkCenter(): boolean {
    const viewport = getViewport();
    if (!viewport) return false;
    const activeMark = viewport.querySelector<HTMLElement>(
      "mark.search-highlight-active",
    );
    if (!activeMark) return false;

    // ── 垂直：mark 在 viewport 居中 ──
    const markRect = activeMark.getBoundingClientRect();
    const viewportRect = viewport.getBoundingClientRect();
    const targetScrollTop =
      viewport.scrollTop +
      markRect.top -
      viewportRect.top +
      markRect.height / 2 -
      viewportRect.height / 2;

    // 主动脱离 follow-bottom（否则会被"回到底部"语义拖回）
    following = false;
    viewport.scrollTo({
      top: Math.max(0, targetScrollTop),
      behavior: "auto",
    });

    // ── 水平：mark 在追踪到的滚动容器中居中 ──
    scrollAncestorsHorizontally(activeMark, viewport);

    return true;
  }

  /**
   * 水平滚动辅助：从 `start` 一路向上，直到 `stopAt`（含但不含 `stopAt`），
   * 找出所有 **可水平滚动** 的祖先容器（`overflow-x: auto|scroll` 且
   * `scrollWidth > clientWidth`），把它们滚到 `start` 水平居中。
   *
   * 为什么需要：
   *   - trace 展开的 detail 里，JSON / Markdown fenced code / tree 常带
   *     `overflow-x: auto` 的容器；active mark 若在它们的水平溢出区（文字
   *     超宽）里，垂直居中后仍可能完全在容器可视范围外 → 用户看不到 active；
   *   - 需要把它们逐个滚到 mark 居中，任一层都不遗漏（栈可能 3~5 层）。
   *
   * 跳过 `stopAt`（`chat-scroll` 垂直容器）：chat 区域水平滚没意义，且通常
   * 也没有 overflow-x 滚动条（内容都在客户端内）；防止误滚整个会话。
   *
   * 仅 `auto|scroll` 才滚；`hidden` 不可滚（滚不动且不该滚）；`visible` 更不。
   */
  function scrollAncestorsHorizontally(
    start: HTMLElement,
    stopAt: HTMLElement,
  ): void {
    if (typeof window === "undefined") return;

    let el: HTMLElement | null = start.parentElement;
    while (el && el !== stopAt && el !== document.body) {
      const cs = window.getComputedStyle(el);
      const ox = cs.overflowX;
      if (ox === "auto" || ox === "scroll") {
        const scrollWidth = el.scrollWidth;
        const clientWidth = el.clientWidth;
        if (scrollWidth > clientWidth) {
          // mark 中心在 el 内容坐标系内的位置
          const markRect = start.getBoundingClientRect();
          const elRect = el.getBoundingClientRect();
          const markCenter =
            markRect.left - elRect.left + el.scrollLeft + markRect.width / 2;
          const targetScrollLeft = markCenter - clientWidth / 2;
          const maxLeft = scrollWidth - clientWidth;

          el.scrollTo({
            left: Math.max(0, Math.min(maxLeft, targetScrollLeft)),
            behavior: "auto",
          });
        }
      }
      el = el.parentElement;
    }
  }

  function errorText(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }
</script>

<div class="relative h-full w-full" bind:this={wrapperEl}>
  {#if visibleMessages.length === 0}
    <EmptyState />
  {:else}
    <SvelteVirtualChat
      bind:this={chat}
      messages={visibleMessages}
      getMessageId={(msg) => msg.id}
      estimatedMessageHeight={280}
      followBottomThresholdPx={24}
      containerClass="h-full"
      viewportClass="h-full chat-scroll"
      onFollowBottomChange={(v) => (following = v)}
      onDebugInfo={(info) => {
        scrollTop = info.scrollTop;
        viewportHeight = info.viewportHeight;
        totalHeight = info.totalHeight;
        measureActiveId();
      }}
    >
      {#snippet renderMessage(message, _index)}
        <div
          class="px-4 py-3 sm:px-6 lg:px-8"
          data-message-id={message.id}
          data-search-role={message.role}
          use:searchHighlight={{
            id: message.id,
            content: message.content ?? "",
            role: message.role,
          }}
        >
          <svelte:boundary>
            {#if message.role === "user"}
              <div class="flex justify-end pl-10 sm:pl-20 md:pl-32">
                <div class="w-fit max-w-2xl">
                  <UserMessage {message} />
                </div>
              </div>
            {:else}
              <div class="pr-6 sm:pr-10 lg:pr-16">
                <AssistantMessage {message} />
              </div>
            {/if}

            {#snippet failed(error, reset)}
              <div
                class="rounded-xl border border-destructive/30 bg-destructive/5 p-3 text-xs"
              >
                <p class="font-medium text-destructive">消息渲染出错</p>
                <p
                  class="mt-1 leading-relaxed text-muted-foreground wrap-break-word"
                >
                  {errorText(error)}
                </p>
                <button
                  type="button"
                  onclick={reset}
                  class="mt-2 text-xs text-destructive underline"
                >
                  重试
                </button>
              </div>
            {/snippet}
          </svelte:boundary>
        </div>
      {/snippet}
    </SvelteVirtualChat>
  {/if}

  <MessageMinimap
    {visibleMessages}
    visible={showMinimap}
    {activeId}
    onSelect={(id) => void scrollToMessage(id)}
  />

  {#if longMessageId}
    {@const scrollId = longMessageId}
    <div
      class="pointer-events-none absolute left-2 top-1/2 z-30 flex -translate-x-1/4 -translate-y-1/2 flex-col gap-1.5"
      role="toolbar"
      aria-label="当前消息快速导航"
      use:autoAnimate
    >
      {#if edgeTopVisible}
        <div transition:fade={{ duration: 180 }}>
          <Button
            variant="secondary"
            size="icon"
            onclick={() => void scrollToMessageEdge(scrollId, "top")}
            class="pointer-events-auto size-8 rounded-full border border-border/50 opacity-10 shadow-lg backdrop-blur-sm transition-all duration-200 hover:-translate-y-0.5 hover:opacity-100 hover:shadow-xl focus-visible:opacity-100 active:translate-y-0 active:scale-95 dark:opacity-30 dark:hover:opacity-100 dark:focus-visible:opacity-100"
            aria-label="跳到本消息顶部"
            title="跳到本消息顶部"
          >
            <IconArrowUp size={16} stroke={1.5} />
          </Button>
        </div>
      {/if}

      {#if edgeBottomVisible}
        <div transition:fade={{ duration: 180 }}>
          <Button
            variant="secondary"
            size="icon"
            onclick={() => void scrollToMessageEdge(scrollId, "bottom")}
            class="pointer-events-auto size-8 rounded-full border border-border/50 opacity-10 shadow-lg backdrop-blur-sm transition-all duration-200 hover:translate-y-0.5 hover:opacity-100 hover:shadow-xl focus-visible:opacity-100 active:translate-y-0 active:scale-95 dark:opacity-30 dark:hover:opacity-100 dark:focus-visible:opacity-100"
            aria-label="跳到本消息底部"
            title="跳到本消息底部"
          >
            <IconArrowDown size={16} stroke={1.5} />
          </Button>
        </div>
      {/if}
    </div>
  {/if}

  {#if showJumpButton}
    <div
      class="pointer-events-none absolute bottom-6 right-3 z-30 animate-slide-up"
    >
      <Button
        variant="secondary"
        size="icon"
        onclick={jumpToBottom}
        class="pointer-events-auto relative size-10 rounded-full border border-border/50 opacity-60 shadow-lg backdrop-blur-sm transition-all duration-200 hover:-translate-y-1 hover:opacity-100 hover:shadow-xl focus-visible:opacity-100 active:scale-95"
        aria-label={messageStore.isLoading ? "任务中，回到底部" : "回到底部"}
        aria-live={messageStore.isLoading ? "polite" : undefined}
        title={messageStore.isLoading ? "任务中 · 回到底部" : "回到底部"}
      >
        <!--
          旋转外环：与箭头同心的缺口圆环，纯 CSS border 实现。
          - border-radius:50% 成圆；border-color 只留上边 → 缺口弧；
          - size-8 (32px) 比 24px 箭头大一圈，同心成套，不贴按钮边也不缩在箭头里；
          - 仅流式时 opacity-100 + 慢速旋转；非流式 opacity-0 渐隐；
          - border-t-primary 走主题变量，light/dark 自动适配；
          - motion-reduce:animate-none 尊重 reduced motion。
        -->
        <span
          aria-hidden="true"
          class="pointer-events-none absolute left-1/2 top-1/2 size-8 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-transparent border-t-primary transition-opacity duration-180 {messageStore.isLoading
            ? 'opacity-100 animate-spin animation-duration-[1.6s] motion-reduce:animate-none'
            : 'opacity-0'}"
        ></span>

        <!-- 向下箭头：24px，始终可见、不旋转，语义恒为“回到底部”。 -->
        <svg
          class="relative"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          focusable="false"
        >
          <path
            d="M12 4.5v15m0 0-5.5-5.5M12 19.5l5.5-5.5"
            fill="none"
            stroke="currentColor"
            stroke-width="1.8"
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        </svg>
      </Button>
    </div>
  {/if}
</div>

<style>
  :global(.chat-scroll) {
    scrollbar-width: thin;
    scrollbar-color: hsl(var(--muted-foreground) / 0.3) transparent;
  }
  :global(.chat-scroll::-webkit-scrollbar) {
    width: 8px;
  }
  :global(.chat-scroll::-webkit-scrollbar-track) {
    background: transparent;
  }
  :global(.chat-scroll::-webkit-scrollbar-thumb) {
    background-color: hsl(var(--muted-foreground) / 0.3);
    border-radius: 12px;
  }
  :global(.chat-scroll::-webkit-scrollbar-thumb:hover) {
    background-color: hsl(var(--muted-foreground) / 0.5);
  }
</style>
