<!-- 消息列表：虚拟滚动 + 自动跟随底部 + DOM 测量式 scrollspy + 比例兜底 + 底部居中"回到底部"按钮 -->
<!-- 长消息快速导航：以"视口垂直中心（按钮所在位置）下方的消息"为锚点；边界可见时按钮自动渐隐 -->
<!--
  远程跳转关键约束（务必保留）：
  - @humanspeak/svelte-virtual-chat 的 scrollToMessage 对"未渲染的目标消息"只会按
    平均高度估算，且 smooth 动画在中途重排时会被打断 → 表现为"滚到半路停下"。
  - 因此所有跨窗口跳转必须走 scrollToMessageSettled：先 instant 驱动 scrollTop
    把目标区推进渲染窗口，等到目标真正进入 DOM，再做精确定位。
  - 长距离跳转禁用 smooth，短距离（已渲染 / 同屏）才用 smooth。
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

  /**
   * 中心锚点消息 id。
   *
   * 语义：**"视口垂直中心（浮动按钮所在位置）下方的那条消息"**。
   * 只有它是长消息（DOM 高度 > 一屏）时，才展示"跳顶部/跳底部"浮动按钮；
   * 保证"按下的按钮一定作用于它下方的那条消息"，不存在视觉和行为的错位。
   */
  let longMessageId = $state<string | undefined>(undefined);

  /**
   * 头/尾按钮可见性：true 表示"对应边界尚未进入视口"，需要展示按钮。
   */
  let edgeTopVisible = $state(false);
  let edgeBottomVisible = $state(false);

  /**
   * 边缘容差：消息头/尾部需要"明确"出画/入画才切换按钮可见性。
   */
  const EDGE_EPSILON = 16;

  /**
   * scrollToMessageSettled 的等待上限（ms）。
   *
   * 虚拟列表把目标推进窗口后，需要 1~2 帧触发渲染 + 测量；
   * 正常场景 100ms 内必然完成；此处留到 1500ms 只为兜底极端慢机器 / 超大
   * 高度消息首次测量；超时后直接落到"估算 + instant 跳转"，绝不无限等待。
   */
  const SCROLL_SETTLE_TIMEOUT_MS = 1500;

  /** settle 期间 requestAnimationFrame 轮询上限（60fps 下约 90 帧）。 */
  const SCROLL_SETTLE_MAX_FRAMES = 90;

  // ── 比例兜底 activeId（DOM 测量不可用时使用）────────────
  let fallbackActiveId = $derived.by(() => {
    const msgs = messageStore.messages;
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

    // scrollspy（保持原语义：视口内可见且 top 最大的节点）
    let bestId: string | undefined;
    let bestTop = -Infinity;

    // 中心锚点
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

      // <=：距离相同时让"后遍历到的（下方那条）"胜出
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
    const m = messageStore.messages;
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
    const len = messageStore.messages.length;
    const last = messageStore.messages.at(-1);
    if (len > prevCount && last?.role === "user") {
      following = true;
      tick().then(() => chat?.scrollToBottom({ smooth: true }));
    }
    prevCount = len;
  });

  let showJumpButton = $derived(
    messageStore.messages.length > 0 && !following && distanceFromBottom > 200,
  );

  let showMinimap = $derived.by(() => {
    const hasNonEmpty = messageStore.messages.some(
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
   * 之所以不用 chat.scrollToMessage 做这一步：
   * 库对未渲染消息只会"一算即跳"，随后对账时又被重排吞掉，
   * 表现为"滚到一半停下"。我们直接操作 scrollTop 给它一个新的
   * 起始窗口位置，让库基于新窗口重新渲染 & 测量。
   */
  function nudgeViewportToRatio(id: string) {
    const viewport = getViewport();
    const msgs = messageStore.messages;
    if (!viewport || msgs.length === 0) return;

    const idx = msgs.findIndex((m) => m.id === id);
    if (idx < 0) return;

    const maxTop = Math.max(0, viewport.scrollHeight - viewport.clientHeight);
    if (maxTop === 0) return;

    // 用消息数组比例做起点估算；高度按整段平均，仅用于"推进窗口"。
    const ratio = msgs.length > 1 ? idx / (msgs.length - 1) : 0;
    const target = Math.max(0, Math.min(maxTop, ratio * maxTop));

    // instant 跳转：不驱动动画，避免与虚拟窗口重排互相干扰
    viewport.scrollTo({ top: target, behavior: "auto" });
  }

  /** 等待某一帧（rAF）。 */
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
   * 确保目标消息被渲染进 DOM，完成后 resolve 其 DOM 元素；超时则返回 null。
   *
   * 算法：
   * 1) 若目标已渲染 → 直接返回；
   * 2) nudgeViewportToRatio 推进窗口 → 等待 1 帧；
   * 3) 每帧复查目标是否已出现，最多 SCROLL_SETTLE_MAX_FRAMES 帧 / 或超时。
   * 4) 若仍未出现（极少见，比如目标数据被外部删除），再补 nudge 一次。
   *
   * 关键：整个过程不使用 smooth，不做 scrollToMessage，
   * 完全依靠"起窗口 + 等待渲染"，从原理上不会出现"滚半路停下"。
   */
  async function ensureMessageRendered(
    id: string,
  ): Promise<HTMLElement | null> {
    const existing = isMessageRendered(id);
    if (existing) return existing;

    nudgeViewportToRatio(id);
    await nextFrame();

    const start = Date.now();
    for (let i = 0; i < SCROLL_SETTLE_MAX_FRAMES; i++) {
      await nextFrame();
      const el = isMessageRendered(id);
      if (el) return el;
      if (Date.now() - start > SCROLL_SETTLE_TIMEOUT_MS) break;
    }

    // 兜底：再 nudged 一次，给一次最新窗口机会
    nudgeViewportToRatio(id);
    await nextFrame();
    return isMessageRendered(id);
  }

  /**
   * 安全滚动到指定消息。
   *
   * 语义：
   * - 目标已渲染：正常走 `chat.scrollToMessage`，短距离可直接 smooth；
   * - 目标未渲染：先 ensureMessageRendered，再 `chat.scrollToMessage` 精确定位；
   * - 始终 force `smooth: false` 当目标原本不在窗口内（长距离），
   *   规避库的平滑动画在中途重排时被打断。
   */
  async function scrollToMessageSettled(
    id: string,
    opts: { smooth?: boolean } = {},
  ) {
    if (!chat) return;
    const wasRendered = isMessageRendered(id) !== null;

    if (!wasRendered) {
      const el = await ensureMessageRendered(id);
      if (!el) {
        // 目标彻底不可达（例如被删除）：不做假滑动，直接返回
        return;
      }
    }

    const smooth = wasRendered && opts.smooth !== false;
    chat.scrollToMessage(id, { smooth });
  }

  /**
   * 从 minimap 跳转到指定消息。
   *
   * 运行期间：不管距离远近都 instant（smooth 会被流式重排打断）；
   * 非运行期间：由 scrollToMessageSettled 决定——已渲染才 smooth。
   * 主动脱离 follow-bottom，避免落点距底 <= 48px 时被后续更新拉回。
   */
  function scrollToMessage(id: string) {
    if (!chat) return;
    following = false;
    void scrollToMessageSettled(id);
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
   * 关键改动：目标若未渲染，先用 ensureMessageRendered 把它带进 DOM，
   * 再按矩形精确对齐；确保"长消息快速导航"不会因虚拟窗口而停在半路。
   *
   * 行为与 smooth 策略：
   * - 目标原先未渲染 → instant（长距离）；
   * - 目标原先已渲染 → 运行中用 instant，非运行中用 smooth。
   *
   * 点击即主动导航 → 显式 following = false。
   */
  async function scrollToMessageEdge(id: string, edge: "top" | "bottom") {
    const wasRendered = isMessageRendered(id) !== null;

    // 未渲染：先把它推进窗口（不驱动动画，不会中途打断）
    if (!wasRendered) {
      const el = await ensureMessageRendered(id);
      if (!el) return;
    }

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

    const smooth = wasRendered && !messageStore.isLoading ? "smooth" : "auto";

    viewport.scrollTo({
      top: Math.max(0, Math.min(target, maxTop)),
      behavior: smooth,
    });
  }

  /**
   * 公开导出的滚动入口。语义与左右浮动按钮完全一致：
   * 仅当"当前中心锚点消息是长消息"时才生效，否则静默 noop。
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
   */
  function resolveActiveMessage(): ChatMessage | undefined {
    const id = measuredActiveId ?? fallbackActiveId;
    if (!id) return undefined;
    return messageStore.messages.find((m) => m.id === id);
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
  {#if messageStore.messages.length === 0}
    <EmptyState />
  {:else}
    <SvelteVirtualChat
      bind:this={chat}
      messages={messageStore.messages}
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
        <div class="px-4 py-3 sm:px-6 lg:px-8" data-message-id={message.id}>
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

  <MessageMinimap visible={showMinimap} {activeId} onSelect={scrollToMessage} />

  <!--
    长消息快速导航：
    - 仅当"中心锚点消息高度超过一屏"时出现（短消息绝不出现）；
    - 位置固定在视口左侧中部，与锚点消息的滚动位置无关 → 永不错位；
  -->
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
      class="pointer-events-none absolute bottom-6 left-1/2 z-30 -translate-x-1/2 animate-slide-up"
    >
      <Button
        variant="secondary"
        size="icon"
        onclick={jumpToBottom}
        class="pointer-events-auto size-10 rounded-full border border-border/50 opacity-10 shadow-lg backdrop-blur-sm transition-all duration-200 hover:-translate-y-1 hover:opacity-100 hover:shadow-xl focus-visible:opacity-100 active:scale-95 dark:opacity-30 dark:hover:opacity-100 dark:focus-visible:opacity-100"
        aria-label="回到底部"
        title="回到底部"
      >
        <IconArrowDown size={18} stroke={1.5} />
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
