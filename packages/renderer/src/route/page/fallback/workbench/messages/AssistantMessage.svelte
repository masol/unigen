<!-- packages/renderer/src/route/page/fallback/workbench/messages/AssistantMessage.svelte -->
<!-- 助手消息 · traces + 流式 markdown · 操作内联到 header（无右键菜单） -->
<!--
  命令回应样式：
  - 当 message.mode === "cmd" 时，气泡整体使用 amber 主题（与用户命令对齐），
    并在头部标识「命令回应」，与普通助手消息形成清晰区分。
  - 普通助手消息沿用 primary/neutral 混合样式，不受影响。
  - 颜色全部基于 Tailwind 内置 amber 色系，light/dark 双模式均已适配。
-->
<script lang="ts">
  import MarkdownView from "$lib/components/markdown/Message.svelte";
  import { Button } from "$lib/components/ui/button";
  import { RelativeTime } from "$lib/components/ui/relative-time";
  import { configStore } from "$lib/store/config.svelte";
  import { hasTraceChildren } from "$lib/store/local/chat.guards";
  import type { ChatMessage } from "$lib/store/local/chat.types";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { buildMessageTranscript } from "$lib/store/local/msg/transcript";
  import {
    formatTokens,
    sumTraceUsage,
    type UsageView,
  } from "$lib/store/local/msg/usage";
  import autoAnimate from "@formkit/auto-animate";
  import {
    IconCheck,
    IconChevronDown,
    IconChevronUp,
    IconClipboardText,
    IconCopy,
    IconLoader2,
    IconRobot,
    IconTerminal2,
    IconTrash,
  } from "@tabler/icons-svelte";
  import Logger from "electron-log/renderer.js";
  import { toast } from "svelte-sonner";
  import TypingDots from "../TypingDots.svelte";
  import { confirmDeleteMessage } from "../confirm.svelte";
  import AgentTrace from "../trace/AgentTrace.svelte";

  let { message }: { message: ChatMessage } = $props();

  let copied = $state(false);

  /** "复制全部"成功态与普通复制独立，避免两个按钮状态串扰。 */
  let copiedAll = $state(false);

  let collapsed = $derived(messageStore.collapsedMessages[message.id] === true);
  let deleting = $derived(messageStore.deletingMessages[message.id] === true);

  /**
   * 命令回应：与用户端命令消息呼应。
   * - 助手消息的 mode 由后端透传（用户消息带 cmd 时，其回应亦为 cmd）；
   * - 若后端暂未透传，则退化为"普通回复"，避免误着色。
   */
  let isCommand = $derived(message.mode === "cmd");

  let hasContent = $derived(
    typeof message.content === "string" && message.content.length > 0,
  );

  let hasTraces = $derived(
    Array.isArray(message.traces) && message.traces.length > 0,
  );

  // 是否实际渲染 trace 由全局开关统一控制
  let showingTraces = $derived(hasTraces && messageStore.tracesVisible);

  // 无内容且（无 trace 或 trace 被全局隐藏）时才显示 shimmer
  let showShimmer = $derived(
    message.streaming && !hasContent && !showingTraces,
  );

  // 汇总当前消息 trace 树上全部节点的 usage
  let usageSummary = $derived.by(() => {
    const summary = sumTraceUsage(message.traces);
    if (!summary || summary.view.total == null) return null;
    return {
      view: summary.view,
      usageNodeCount: summary.usageNodeCount,
      total: summary.view.total,
    };
  });

  let usageLive = $derived(message.streaming === true);

  function hasRunningTrace(traces?: ChatMessage["traces"]): boolean {
    if (!Array.isArray(traces) || traces.length === 0) return false;
    for (const node of traces) {
      if (!node) continue;
      if (node.status === "running" && node.streaming !== false) return true;
      if (
        hasTraceChildren(node) &&
        Array.isArray(node.children) &&
        hasRunningTrace(node.children)
      ) {
        return true;
      }
    }
    return false;
  }

  let traceRunning = $derived(hasRunningTrace(message.traces));

  let autoExpand = $derived(
    message.streaming === true && !hasContent && traceRunning,
  );

  /**
   * 命令回应气泡的容器 class。
   * 与用户命令消息呼应：左 4px amber 竖条 + amber 边框，与普通助手消息区分。
   */
  let bubbleClass = $derived.by(() => {
    const base =
      "min-w-0 rounded-2xl p-3 text-sm leading-relaxed wrap-break-word transition-colors";
    if (message.isError) {
      return `${base} border border-destructive/30 bg-destructive/5`;
    }
    if (isCommand) {
      return `${base} border border-amber-500/25 bg-amber-500/5 text-foreground border-l-4 border-l-amber-500/60`;
    }
    return `${base} border border-border/50 bg-muted/40 text-foreground`;
  });

  function buildTotalUsageTooltip(
    view: UsageView,
    live: boolean,
    nodeCount: number,
  ): string {
    const lines: string[] = [];
    lines.push(
      live ? "总 Token 正在累加中…" : "总 Token 消耗（已汇总全部节点）",
    );
    lines.push(`Agent数量: ${nodeCount}`);
    if (view.total != null) {
      lines.push(`总计: ${view.total.toLocaleString()} tok`);
    }

    const push = (label: string, value?: number, indent = false) => {
      if (value == null) return;
      lines.push(`${indent ? "  " : ""}${label}: ${value.toLocaleString()}`);
    };

    if (
      view.input != null ||
      view.noCache != null ||
      view.cacheRead != null ||
      view.cacheWrite != null
    ) {
      lines.push("输入:");
      push("总计", view.input, true);
      push("无缓存", view.noCache, true);
      push("缓存读取", view.cacheRead, true);
      push("缓存写入", view.cacheWrite, true);
    }
    if (view.output != null || view.text != null || view.reasoning != null) {
      lines.push("输出:");
      push("总计", view.output, true);
      push("正文", view.text, true);
      push("推理", view.reasoning, true);
    }

    return lines.join("\n");
  }

  function copy() {
    if (!hasContent) return;
    navigator.clipboard?.writeText(message.content);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  async function copyAll() {
    try {
      const text = buildMessageTranscript(message);
      await navigator.clipboard.writeText(text);
      copiedAll = true;
      setTimeout(() => (copiedAll = false), 1500);
    } catch (err) {
      toast.error(
        err instanceof Error ? `复制失败：${err.message}` : "复制失败",
      );
    }
  }

  function toggleCollapse() {
    messageStore.toggleMessage(message.id);
  }

  async function deleteMessage() {
    const ok = await confirmDeleteMessage();
    if (!ok) return;
    await messageStore.deleteMessage(message.id);
  }

  /**
   * 渲染层局部兜底用：把错误对象压成可读文本。
   *
   * 之所以不用 toast：此路径在 render 期间被 svelte:boundary 调用，
   * toast 的挂载副作用不应在渲染流里触发（既可能被 Svelte 5 打断，
   * 也会在每次错误时刷屏）。
   */
  function errorText(err: unknown): string {
    if (err instanceof Error) return err.message;
    if (typeof err === "string") return err;
    try {
      return JSON.stringify(err);
    } catch {
      return String(err);
    }
  }

  /**
   * svelte:boundary 的 onerror 回调：把完整错误（含 stack）打到控制台。
   *
   * 为什么必须显式 Logger.error 而不是只靠 fallback UI 里的文本：
   *   - fallback 里的错误文本只有 `message`，没有 stack；
   *   - 一旦某次渲染被边界吞下（例如 addon 里 setAttribute 抛错），
   *     没有 stack 就很难定位究竟是哪一层组件出问题；
   *   - Logger.error 会把 Error 对象原样输出，DevTools 可展开 stack。
   */
  function onAgentTraceError(err: unknown): void {
    Logger.error("[AssistantMessage] AgentTrace render failed:", err);
  }

  function onMarkdownError(err: unknown): void {
    Logger.error("[AssistantMessage] Markdown render failed:", err);
  }
</script>

<div class="group/msg flex min-w-0 flex-col gap-2" use:autoAnimate>
  <!-- Header：图标 → 标识（AI / 命令回应）→ 按钮区 → 总 token → 开始时间 -->
  <div class="flex min-w-0 items-center gap-2">
    <div
      class={isCommand
        ? "flex size-6 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300"
        : "flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"}
    >
      {#if isCommand}
        <IconTerminal2 size={14} stroke={1.75} />
      {:else}
        <IconRobot size={15} stroke={1.5} />
      {/if}
    </div>

    {#if isCommand}
      <span
        class="inline-flex shrink-0 items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-amber-700 dark:text-amber-300"
      >
        <span>外援</span>
      </span>
    {:else}
      <span class="shrink-0 text-xs font-medium text-foreground">AI</span>
    {/if}

    <div
      class="flex min-w-0 items-center gap-0.5 transition-opacity duration-200 {deleting
        ? 'opacity-100'
        : 'opacity-0 group-hover/msg:opacity-100 focus-within:opacity-100'}"
    >
      <!-- 删除 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={deleteMessage}
        disabled={messageStore.isLoading || deleting}
        class="group size-6 shrink-0 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-destructive/10 hover:text-destructive active:scale-90 active:bg-destructive/20"
        aria-label={deleting ? "正在删除…" : "删除消息"}
        title={deleting ? "正在删除…" : "删除消息"}
      >
        {#if deleting}
          <IconLoader2 size={14} stroke={1.5} class="animate-spin" />
        {:else}
          <IconTrash
            size={14}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        {/if}
      </Button>

      <!-- 折叠 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={toggleCollapse}
        class="group size-6 shrink-0 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
        aria-label={collapsed ? "展开消息" : "折叠消息"}
        title={collapsed ? "展开消息" : "折叠消息"}
      >
        {#if collapsed}
          <IconChevronDown
            size={14}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        {:else}
          <IconChevronUp
            size={14}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        {/if}
      </Button>

      <!-- 复制（仅正文） -->
      <Button
        variant="ghost"
        size="icon"
        onclick={copy}
        disabled={!hasContent}
        class="group size-6 shrink-0 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 disabled:opacity-30"
        aria-label="复制消息内容"
        title="复制消息内容"
      >
        {#if copied}
          <IconCheck
            size={14}
            stroke={1.5}
            class="text-primary transition-transform duration-200 group-active:scale-110"
          />
        {:else}
          <IconCopy
            size={14}
            stroke={1.5}
            class="transition-transform duration-200 group-active:scale-110"
          />
        {/if}
      </Button>

      <!-- 复制全部（含 trace 历史） -->
      {#if hasTraces}
        <Button
          variant="ghost"
          size="icon"
          onclick={copyAll}
          class="group size-6 shrink-0 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 disabled:opacity-30"
          aria-label="复制完整内容（含 trace 历史）"
          title="复制完整内容（含 trace 历史）"
        >
          {#if copiedAll}
            <IconCheck
              size={14}
              stroke={1.5}
              class="text-primary transition-transform duration-200 group-active:scale-110"
            />
          {:else}
            <IconClipboardText
              size={14}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          {/if}
        </Button>
      {/if}
    </div>

    <!-- 总 token 消耗 -->
    {#if usageSummary}
      <span
        class="inline-flex shrink-0 cursor-help items-center gap-1 rounded-md border px-1.5 py-px font-mono text-xs tabular-nums opacity-0 transition-all duration-200 group-hover/msg:opacity-100 {usageLive
          ? 'token-total-live border-primary/20 bg-primary/5 text-primary/80'
          : 'border-border/50 bg-muted/30 text-muted-foreground'}"
        title={buildTotalUsageTooltip(
          usageSummary.view,
          usageLive,
          usageSummary.usageNodeCount,
        )}
        aria-label={`总 Token 消耗 ${formatTokens(usageSummary.total)}${usageLive ? "，正在累加" : "，已汇总全部节点"}`}
      >
        <span
          class="font-sans text-[10px] font-medium tracking-tight opacity-70"
        >
          总计
        </span>
        <span>{formatTokens(usageSummary.total)} tok</span>
      </span>
    {/if}

    <!-- 开始时间 -->
    {#if message.timestamp > 0}
      <span
        class="shrink-0 text-[11px] leading-none text-muted-foreground/70 opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
      >
        <RelativeTime
          date={message.timestamp}
          formatStyle="narrow"
          locale={configStore.lang}
          updateInterval={60_000}
        />
      </span>
    {/if}
  </div>

  {#if collapsed}
    <button
      type="button"
      onclick={toggleCollapse}
      class="flex items-center gap-2 self-start rounded-xl border border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground transition-all duration-200 hover:bg-muted/40 hover:text-foreground active:scale-95"
    >
      <IconChevronDown size={14} stroke={1.5} />
      <span>消息已折叠 · 点击展开</span>
    </button>
  {:else}
    {#if showingTraces}
      <!--
        局部 boundary：trace 渲染失败时只降级它自己，不影响下方 MarkdownView。
        这样「正文内容」始终能渲染出来——用户关心的是回答，trace 只是附赠。
      -->
      <svelte:boundary onerror={onAgentTraceError}>
        <AgentTrace nodes={message.traces ?? []} {autoExpand} />
        {#snippet failed(error)}
          <div
            class="rounded-xl border border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
          >
            思考过程渲染失败（不影响正文）：{errorText(error)}
          </div>
        {/snippet}
      </svelte:boundary>
    {/if}

    {#if hasContent}
      <!--
        data-search-content：
          搜索高亮（advanced-mark.js，由 ChatMessageList 的 use:searchHighlight
          action 驱动）的 DOM 锚点。searchHighlight 在每条 message 容器上
          querySelectorAll('[data-search-content]') 定位此 bubble，并对其内部的
          文本节点 mark / markRegExp —— 因此该 data-attribute 必须落在
          <MarkdownView> 的**外层**（bubble div），才能覆盖最终渲染出的全部文本。

        boundary 包裹 MarkdownView：
          局部 boundary 捕获 markdown 渲染错误，降级为 <pre> 纯文本；
          由于 <pre> 也是 [data-search-content] 的后代，高亮仍可工作。
      -->
      <div class={bubbleClass} data-search-content>
        <svelte:boundary onerror={onMarkdownError}>
          <MarkdownView {message} streaming={message.streaming} />
          {#snippet failed(error)}
            <div class="space-y-2">
              <p class="text-xs text-destructive">
                消息内容渲染失败（已降级为纯文本）：{errorText(error)}
              </p>
              <pre
                class="whitespace-pre-wrap wrap-break-word font-mono text-xs leading-relaxed text-foreground">{message.content}</pre>
            </div>
          {/snippet}
        </svelte:boundary>
      </div>
    {:else if showShimmer}
      <div
        class="flex items-center rounded-2xl border border-border/50 bg-muted/40 px-3 py-2.5"
      >
        <TypingDots label="正在思考" />
      </div>
    {/if}
  {/if}
</div>

<style>
  .token-total-live {
    background-image: linear-gradient(
      110deg,
      hsl(var(--primary) / 0.04) 0%,
      hsl(var(--primary) / 0.16) 45%,
      hsl(var(--primary) / 0.04) 100%
    );
    background-size: 240% 100%;
    animation: token-total-shimmer 2.6s linear infinite;
    will-change: background-position;
  }

  @keyframes token-total-shimmer {
    0% {
      background-position: 140% 0;
    }
    100% {
      background-position: -140% 0;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .token-total-live {
      animation: none;
      background-image: none;
      will-change: auto;
    }
  }
</style>
