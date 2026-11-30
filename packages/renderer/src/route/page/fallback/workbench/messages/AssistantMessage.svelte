<!-- 助手消息 · traces + 流式 markdown · 操作内联到 header（无右键菜单） -->
<script lang="ts">
  import MarkdownView from "$lib/components/markdown/Message.svelte";
  import { Button } from "$lib/components/ui/button";
  import { RelativeTime } from "$lib/components/ui/relative-time";
  import { configStore } from "$lib/store/config.svelte";
  import { hasTraceChildren } from "$lib/store/local/chat.guards";
  import type { ChatMessage } from "$lib/store/local/chat.types";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import { buildMessageTranscript } from "$lib/store/local/msg/transcript";
  import autoAnimate from "@formkit/auto-animate";
  import {
    IconCheck,
    IconChevronDown,
    IconChevronUp,
    IconClipboardText,
    IconCopy,
    IconLoader2,
    IconRobot,
    IconTrash,
  } from "@tabler/icons-svelte";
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

  // 防御 content 可能为 null（历史落盘 / 旧版本数据）：
  // 直接用 message.content.length 会在 undefined 上抛错。
  let hasContent = $derived(
    typeof message.content === "string" && message.content.length > 0,
  );

  // 使用 Array.isArray 而非仅判 truthy：历史数据里 traces 若被意外序列化为
  // 非数组对象，后续 `for...of` 会直接抛 TypeError 打断整条渲染。
  let hasTraces = $derived(
    Array.isArray(message.traces) && message.traces.length > 0,
  );

  // 是否实际渲染 trace 由全局开关统一控制
  let showingTraces = $derived(hasTraces && messageStore.tracesVisible);

  // 无内容且（无 trace 或 trace 被全局隐藏）时才显示 shimmer
  let showShimmer = $derived(
    message.streaming && !hasContent && !showingTraces,
  );

  // 递归检测 trace 树中是否存在仍在运行的节点。
  // 子节点判定必须走 hasTraceChildren：agent 之外，tool 也可能持有 children
  // （如 run_cap 启动的 PAC agent 挂在 tool 下），只递归 agent 会漏检。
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

  /**
   * 思考骨架自动展开条件（主流 Agent 模式）：
   * - 消息正在流式生成（历史加载的消息 streaming 为 false → 全部收起）；
   * - 尚未输出正文内容（一旦开始输出正文 → 全部收起）；
   * - 思考仍在进行中（存在 running trace，思考结束 → 全部收起）。
   * 三者同时成立时，才允许自动展开有子节点的 trace 节点。
   */
  let autoExpand = $derived(
    message.streaming === true && !hasContent && traceRunning,
  );

  function copy() {
    if (!hasContent) return;
    navigator.clipboard?.writeText(message.content);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  /**
   * 复制完整内容（含 trace 历史 + 正文）。
   *
   * 输出格式见 `$lib/store/local/msg/transcript.ts`：结构稳定、时间与
   * usage 全量保留，方便其它 AI 审查从思考到最终输出的全过程。
   * 采用 async/await 以便失败反馈到位（普通 copy 走 fire-and-forget）。
   */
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
</script>

<div class="group/msg flex min-w-0 flex-col gap-2" use:autoAnimate>
  <!-- Header：Robot图标 → AI → 按钮区 → 开始时间 -->
  <div class="flex min-w-0 items-center gap-2">
    <div
      class="flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"
    >
      <IconRobot size={15} stroke={1.5} />
    </div>

    <span class="shrink-0 text-xs font-medium text-foreground">AI</span>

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

      <!--
        复制全部（含 trace 历史，供其它 AI 审查）。
        无 trace 时 transcript 与"复制"完全等价（只有正文），属于重复入口，
        故整颗按钮不渲染。
      -->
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

    <!-- 开始时间：紧随按钮区右侧；timestamp 为 message.start 的下发时刻 -->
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
      <AgentTrace nodes={message.traces ?? []} {autoExpand} />
    {/if}

    {#if hasContent}
      <div
        class={[
          "min-w-0 rounded-2xl p-3 text-sm leading-relaxed wrap-break-word",
          message.isError
            ? "border border-destructive/30 bg-destructive/5"
            : "border border-border/50 bg-muted/40 text-foreground",
        ]}
      >
        <MarkdownView {message} streaming={message.streaming} />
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
