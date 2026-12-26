<!-- 用户消息气泡 · 纯文本（不渲染 Markdown）· 长内容默认收 6 行 · 字体/行高跟随 Markdown 阅读外观配置 -->
<!--
  命令样式：
  - 当 message.mode === "cmd" 时，气泡整体使用 amber（琥珀）主题：
      · 左侧 3px 竖条（更醒目的"指令/运行中"暗示）
      · 边框 & 底色整体偏 amber，与普通用户消息的 primary 粉/蓝形成强对比
      · 顶部挂一个"命令"chips，一望即可辨识
      · 命令消息不允许"编辑"与"重新运行"——后端以 slash 语义解析内容，
        改内容即等于换成另一条命令，重放又可能造成副作用，故从 UI 与
        handler 两侧短路（隐藏按钮 + 函数内 early return 双保险）
  - 上述颜色在 light/dark 下都基于 --amber（Tailwind 内置调色板），
    不依赖自定义 token，可自动双模式适配。
  - 普通消息保持原样式，不引入任何额外交互负担。

  data-search-content（搜索高亮锚点）：
  - assistant 侧一直有这个属性；user 侧曾遗漏 → 全局搜索"在用户消息里搜不到高亮"。
  - 现在补上：`search-highlight.svelte.ts` 的 `[data-search-content]` 查询即可
    命中用户消息气泡。是否过滤用户消息，由上层 `searchStore.includeUserMessages`
    配合 `ChatMessageList` 上的 `data-search-role="user"` 决定（避免和助手消息
    共用一套搜索口径）。
-->
<script lang="ts">
  import { Button } from "$lib/components/ui/button";
  import * as Chat from "$lib/components/ui/chat";
  import { RelativeTime } from "$lib/components/ui/relative-time";
  import * as Rename from "$lib/components/ui/rename";
  import { configStore } from "$lib/store/config.svelte";
  import type { ChatMessage } from "$lib/store/local/chat.types";
  import { messageStore } from "$lib/store/local/msg.svelte";
  import autoAnimate from "@formkit/auto-animate";
  import {
    IconCheck,
    IconChevronDown,
    IconChevronUp,
    IconCopy,
    IconLoader2,
    IconPencil,
    IconRefresh,
    IconTerminal2,
    IconTrash,
    IconUser,
  } from "@tabler/icons-svelte";
  import { toast } from "svelte-sonner";
  import { confirmDeleteMessage, confirmRerun } from "../confirm.svelte";
  import MessageAttachments from "./MessageAttachments.svelte";
  import MessageHeader from "./MessageHeader.svelte";

  const editInputId = $props.id();
  let { message }: { message: ChatMessage } = $props();

  let copied = $state(false);

  /**
   * 长内容折叠状态（展开 / 折叠）。
   *
   * 从组件本地 `$state` 提升到 store（`contentExpandedMessages[message.id]`）：
   *   - 虚拟滚动卸载/重挂载时状态不丢；
   *   - 搜索命中定位（`Workbench.locateHit`）跨组件把该 id 置为 true 即可展开，
   *     让命中的 mark 从 line-clamp 裁剪区进入可视区。
   */
  let contentExpanded = $derived(
    messageStore.contentExpandedMessages[message.id] === true,
  );

  let isEditing = $state(false);

  let collapsed = $derived(messageStore.collapsedMessages[message.id] === true);
  let deleting = $derived(messageStore.deletingMessages[message.id] === true);

  let files = $derived(message.files ?? []);

  // 命令消息：用于整套样式切换（边框 / 背景 / 左侧色条 / 顶标），
  // 同时作为「禁用编辑与重发」的唯一判据。
  let isCommand = $derived(message.mode === "cmd");

  // 字体/行高与 Markdown 阅读外观保持一致
  let fontSize = $derived(configStore.markdownFontSize);
  let lineHeight = $derived(configStore.markdownLineHeight);

  let isLongContent = $derived.by(() => {
    const text = message.content ?? "";
    if (text.length > 600) return true;
    return text.split("\n").length > 6;
  });

  let showFullContent = $derived(!isLongContent || contentExpanded);

  /**
   * 命令消息气泡的容器 class。
   *
   * 普通消息走 `border-primary/15 bg-primary/8`（现有样式）；
   * 命令消息切到 amber 主题，并额外加 `border-l-4`（左侧 4px 竖条）。
   * 在 dark 模式下 amber 会自然提亮（Tailwind 内置 amber 色系已按 theme
   * 处理），无需额外 dark: 变体。
   */
  let bubbleClass = $derived.by(() => {
    const base =
      "min-w-0 rounded-2xl p-3 text-foreground wrap-break-word transition-colors";
    if (isCommand) {
      return `${base} border border-amber-500/30 bg-amber-500/8 border-l-4 border-l-amber-500/70`;
    }
    return `${base} border border-primary/15 bg-primary/8`;
  });

  function copy() {
    navigator.clipboard?.writeText(message.content);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  function toggleCollapse() {
    messageStore.toggleMessage(message.id);
  }

  /**
   * 切换长内容展开 / 折叠。
   *
   * 写入 store（而非组件本地 $state），这样虚拟滚动卸载重挂载后状态仍在；
   * 搜索定位 `Workbench.locateHit` 也走同一个 map。
   */
  function toggleContentExpanded() {
    messageStore.contentExpandedMessages[message.id] = !contentExpanded;
  }

  /**
   * 进入编辑态。
   *
   * 命令消息（mode === "cmd"）不进入编辑：后端以命令语法解析原始输入，
   * 局部改写会破坏命令语义，无"部分修改"含义，应作废后重新输入。
   * 这一层是按钮隐藏之外的第二道防线（例如通过键盘/程序路径触发）。
   */
  function startEditing() {
    if (isCommand) return;
    if (messageStore.isLoading || deleting) return;
    if (collapsed) messageStore.toggleMessage(message.id);
    isEditing = true;
  }

  function validateMessage(value: string): boolean {
    return value.trim().length > 0;
  }

  function handleMessageInvalid(): void {
    toast.error("消息内容不能为空");
  }

  async function saveInlineEdit(value: string): Promise<boolean> {
    if (messageStore.isLoading || deleting) {
      toast.error("正在处理中，请稍后再试");
      return false;
    }
    // 命令消息不可编辑；即使通过外部路径触发了保存，也要拒绝。
    if (isCommand) {
      toast.error("命令消息不支持编辑");
      return false;
    }

    const content = value.trim();
    if (!content) {
      toast.error("消息内容不能为空");
      return false;
    }

    if (content === message.content) {
      toast.info("内容未修改");
      isEditing = false;
      return true;
    }

    try {
      await messageStore.resendFrom(message.id, content);
      isEditing = false;
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "保存失败，请稍后重试");
      return false;
    }
  }

  function cancelInlineEdit(): void {
    isEditing = false;
  }

  /**
   * 从当前用户消息重新执行。
   *
   * 命令消息不允许通过"重新运行"路径重放：命令通常伴随不可撤回的副作用
   * （壳命令、系统调用等），语义上应由用户重新输入；从 UI 层上也不提供
   * 一个"悄悄再执行一次"的入口。
   */
  async function resendFromHere() {
    if (isCommand) return;
    const ok = await confirmRerun();
    if (!ok) return;
    await messageStore.resendFrom(message.id);
  }

  async function deleteMessage() {
    const ok = await confirmDeleteMessage();
    if (!ok) return;
    await messageStore.deleteMessage(message.id);
  }
</script>

{#snippet inlineSaveButton({
  save,
}: {
  save?: () => void;
  props?: Record<string, unknown>;
})}
  <Button
    type="button"
    size="sm"
    class="h-7 rounded-lg px-2 text-xs"
    onclick={() => save?.()}
    disabled={messageStore.isLoading || deleting}
  >
    {#if messageStore.isLoading}
      <IconLoader2 size={12} stroke={1.5} class="animate-spin" />
      保存中…
    {:else}
      <IconCheck size={12} stroke={1.5} />
      保存并重新执行
    {/if}
  </Button>
{/snippet}

{#snippet inlineCancelButton({
  cancel,
}: {
  cancel?: () => void;
  props?: Record<string, unknown>;
})}
  <Button
    type="button"
    variant="outline"
    size="sm"
    class="h-7 rounded-lg px-2 text-xs"
    onclick={() => cancel?.()}
    disabled={messageStore.isLoading || deleting}
  >
    取消
  </Button>
{/snippet}

<div class="group/msg flex min-w-0 flex-col gap-1.5" use:autoAnimate>
  <MessageHeader role="user">
    {#snippet identity()}
      {#if isCommand}
        <!-- 命令消息：identity 中直接给出"命令"标识，替代普通"你"标签 -->
        <span
          class="inline-flex items-center gap-1 rounded-md border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[11px] font-medium leading-none text-amber-700 dark:text-amber-300"
        >
          <IconTerminal2 size={11} stroke={2} />
          <span>呼叫外援</span>
        </span>
      {:else}
        <span class="text-xs font-medium text-muted-foreground">你</span>
      {/if}
      <Chat.BubbleAvatar class="size-6 shrink-0">
        <Chat.BubbleAvatarFallback
          class={isCommand
            ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
            : "bg-primary/10 text-primary"}
        >
          {#if isCommand}
            <IconTerminal2 size={14} stroke={1.75} />
          {:else}
            <IconUser size={15} stroke={1.5} />
          {/if}
        </Chat.BubbleAvatarFallback>
      </Chat.BubbleAvatar>
    {/snippet}

    {#snippet actions()}
      {#if message.timestamp > 0}
        <span
          class="mr-1 shrink-0 text-[11px] leading-none text-muted-foreground/70 opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
        >
          <RelativeTime
            date={message.timestamp}
            formatStyle="narrow"
            locale={configStore.lang}
            updateInterval={60_000}
          />
        </span>
      {/if}

      <Button
        variant="ghost"
        size="icon"
        onclick={copy}
        class="group size-6 rounded-lg text-muted-foreground opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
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
        显隐（opacity-0 / group-hover/msg:opacity-100）放在外层 wrapper，
        按钮自身不再承担显隐职责。原因：Button 基础变体里带有
        `disabled:opacity-*`，若与 `opacity-0` 写在同一个元素上，
        disabled 状态下前者特异性更高会覆盖后者，导致"离开后按钮不消失"。
        把显隐移到 wrapper 后，外层 opacity: 0 会与按钮自身 opacity 相乘
        归零，无论 Button 内部对 disabled 做什么都成立。
      -->
      <span
        class="inline-flex transition-all duration-200 opacity-0 group-hover/msg:opacity-100"
      >
        <Button
          variant="ghost"
          size="icon"
          onclick={toggleCollapse}
          disabled={isEditing}
          class="group size-6 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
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
      </span>

      <!-- 命令消息：不提供"编辑"与"重新运行"入口 -->
      {#if !isCommand}
        <span
          class="inline-flex transition-all duration-200 opacity-0 group-hover/msg:opacity-100"
        >
          <Button
            variant="ghost"
            size="icon"
            onclick={startEditing}
            disabled={messageStore.isLoading || deleting || isEditing}
            class="group size-6 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
            aria-label="修改消息"
            title="修改消息"
          >
            <IconPencil
              size={14}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          </Button>
        </span>

        <span
          class="inline-flex transition-all duration-200 opacity-0 group-hover/msg:opacity-100"
        >
          <Button
            variant="ghost"
            size="icon"
            onclick={resendFromHere}
            disabled={messageStore.isLoading || deleting || isEditing}
            class="group size-6 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80"
            aria-label="重新运行"
            title="重新运行"
          >
            <IconRefresh
              size={14}
              stroke={1.5}
              class="transition-transform duration-200 group-active:scale-110"
            />
          </Button>
        </span>
      {/if}

      <span
        class="inline-flex transition-all duration-200 {deleting
          ? 'opacity-100'
          : 'opacity-0 group-hover/msg:opacity-100'}"
      >
        <Button
          variant="ghost"
          size="icon"
          onclick={deleteMessage}
          disabled={messageStore.isLoading || deleting || isEditing}
          class="group size-6 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-destructive/10 hover:text-destructive active:scale-90 active:bg-destructive/20"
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
      </span>
    {/snippet}
  </MessageHeader>

  {#if isEditing && !isCommand}
    <div
      class="min-w-0 rounded-2xl border border-primary/15 bg-primary/8 p-3 text-foreground"
      style:font-size="{fontSize}px"
      style:line-height={lineHeight}
    >
      <label class="sr-only" for={editInputId}>编辑消息</label>
      <Rename.Provider>
        <Rename.Root
          id={editInputId}
          this="div"
          inputTag="textarea"
          mode="edit"
          value={message.content}
          class="min-w-0 w-full"
          inputClass="min-h-28 w-full resize-y rounded-xl border border-border bg-background px-3 py-2 text-foreground outline-none focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px]"
          validate={validateMessage}
          onInvalid={handleMessageInvalid}
          onSave={saveInlineEdit}
          onCancel={cancelInlineEdit}
        />

        <div class="mt-2 flex items-center justify-between gap-2">
          <span class="text-[11px] text-muted-foreground">
            Ctrl/⌘ + Enter 保存 · Esc 取消
          </span>
          <div class="flex shrink-0 items-center gap-1.5">
            <Rename.Cancel child={inlineCancelButton} />
            <Rename.Save child={inlineSaveButton} />
          </div>
        </div>
      </Rename.Provider>
    </div>
  {:else if !collapsed}
    <!-- 注意：此处新增 `data-search-content`，修复"用户消息无搜索高亮"的根因。 -->
    <div
      class={bubbleClass}
      style:font-size="{fontSize}px"
      style:line-height={lineHeight}
      data-search-content
    >
      <!--
        单个 `<div>` 承载正文，line-clamp 与否仅通过 class 切换：
          · 避免 `contentExpanded` 展开/折叠时重建 DOM 子树（旧 DOM 里已经由
            advanced-mark.js 创建的 `<mark>` 会随旧 div 被销毁 → 搜索定位瞬间失效）；
          · 折叠 → 展开只调 class，mark 的位置随之正确，无需额外重排。
        命令消息的"等宽字体渲染首字节命令片段"仍通过 class:font-mono 保留。
      -->
      <div
        class="whitespace-pre-wrap wrap-break-word"
        class:line-clamp-6={!showFullContent}
        class:font-mono={isCommand}
      >
        {message.content ?? ""}
      </div>
    </div>

    {#if isLongContent}
      <button
        type="button"
        onclick={toggleContentExpanded}
        class="flex items-center gap-1 self-end rounded-lg px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      >
        {#if contentExpanded}
          <IconChevronUp size={12} stroke={1.5} />
          <span>收起</span>
        {:else}
          <IconChevronDown size={12} stroke={1.5} />
          <span>展开全部</span>
        {/if}
      </button>
    {/if}

    {#if files.length > 0}
      <MessageAttachments {files} />
    {/if}
  {:else}
    <button
      type="button"
      onclick={toggleCollapse}
      class="flex items-center gap-2 self-end rounded-xl border border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground transition-all duration-200 hover:bg-muted/40 hover:text-foreground active:scale-95"
    >
      <IconChevronDown size={14} stroke={1.5} />
      <span>消息已折叠 · 点击展开</span>
    </button>
  {/if}
</div>
