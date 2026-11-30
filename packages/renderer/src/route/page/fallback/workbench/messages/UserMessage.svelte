<!-- 用户消息气泡 · 纯文本（不渲染 Markdown）· 长内容默认收 6 行 · 字体/行高跟随 Markdown 阅读外观配置 -->
<!--
  宽度策略（关键）：
  - 内部不再声明 max-width / items-end；
  - 让父级（ChatMessageList）的 w-fit max-w-2xl wrapper 负责宽度；
  - 这样可以避免 flex-col + min-w-0 + max-w-full 形成的 shrink-to-fit 循环依赖，
    进而出现"一列宽"的问题。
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

  // 长内容折叠：默认 6 行，展开后显示全部。
  let contentExpanded = $state(false);

  let isEditing = $state(false);

  let collapsed = $derived(messageStore.collapsedMessages[message.id] === true);
  let deleting = $derived(messageStore.deletingMessages[message.id] === true);

  let files = $derived(message.files ?? []);

  // 字体/行高与 Markdown 阅读外观保持一致
  let fontSize = $derived(configStore.markdownFontSize);
  let lineHeight = $derived(configStore.markdownLineHeight);

  let isLongContent = $derived.by(() => {
    const text = message.content ?? "";
    if (text.length > 600) return true;
    return text.split("\n").length > 6;
  });

  let showFullContent = $derived(!isLongContent || contentExpanded);

  function copy() {
    navigator.clipboard?.writeText(message.content);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  function toggleCollapse() {
    messageStore.toggleMessage(message.id);
  }

  function startEditing() {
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

    const content = value.trim();
    if (!content) {
      toast.error("消息内容不能为空");
      return false;
    }

    if (content === message.content) {
      // 内容未变化：不做无用的重跑，用清晰的反馈让用户知道发生了什么；
      // 想原地重跑请使用"重新运行"按钮。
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

  async function resendFromHere() {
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

{#snippet inlineSaveButton({ save }: { save: () => void })}
  <Button
    type="button"
    size="sm"
    class="h-7 rounded-lg px-2 text-xs"
    onclick={save}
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

{#snippet inlineCancelButton({ cancel }: { cancel: () => void })}
  <Button
    type="button"
    variant="outline"
    size="sm"
    class="h-7 rounded-lg px-2 text-xs"
    onclick={cancel}
    disabled={messageStore.isLoading || deleting}
  >
    取消
  </Button>
{/snippet}

<div class="group/msg flex min-w-0 flex-col gap-1.5" use:autoAnimate>
  <MessageHeader role="user">
    {#snippet identity()}
      <span class="text-xs font-medium text-muted-foreground">你</span>
      <Chat.BubbleAvatar class="size-6 shrink-0">
        <Chat.BubbleAvatarFallback class="bg-primary/10 text-primary">
          <IconUser size={15} stroke={1.5} />
        </Chat.BubbleAvatarFallback>
      </Chat.BubbleAvatar>
    {/snippet}

    {#snippet actions()}
      <!-- 开始时间：置于操作区最左端（用户消息的操作区位于头像左侧），与 AI 侧镜像 -->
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

      <!-- 复制 -->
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

      <!-- 折叠 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={toggleCollapse}
        disabled={isEditing}
        class="group size-6 rounded-lg text-muted-foreground opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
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

      <!-- 修改 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={startEditing}
        disabled={messageStore.isLoading || deleting || isEditing}
        class="group size-6 rounded-lg text-muted-foreground opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
        aria-label="修改消息"
        title="修改消息"
      >
        <IconPencil
          size={14}
          stroke={1.5}
          class="transition-transform duration-200 group-active:scale-110"
        />
      </Button>

      <!-- 重新运行 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={resendFromHere}
        disabled={messageStore.isLoading || deleting || isEditing}
        class="group size-6 rounded-lg text-muted-foreground opacity-0 transition-all duration-200 hover:bg-accent hover:text-foreground active:scale-90 active:bg-accent/80 group-hover/msg:opacity-100"
        aria-label="重新运行"
        title="重新运行"
      >
        <IconRefresh
          size={14}
          stroke={1.5}
          class="transition-transform duration-200 group-active:scale-110"
        />
      </Button>

      <!-- 删除 -->
      <Button
        variant="ghost"
        size="icon"
        onclick={deleteMessage}
        disabled={messageStore.isLoading || deleting || isEditing}
        class="group size-6 rounded-lg text-muted-foreground transition-all duration-200 hover:bg-destructive/10 hover:text-destructive active:scale-90 active:bg-destructive/20 {deleting
          ? 'opacity-100'
          : 'opacity-0 group-hover/msg:opacity-100'}"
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
    {/snippet}
  </MessageHeader>

  {#if isEditing}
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
    <div
      class="min-w-0 rounded-2xl border border-primary/15 bg-primary/8 p-3 text-foreground wrap-break-word"
      style:font-size="{fontSize}px"
      style:line-height={lineHeight}
    >
      {#if showFullContent}
        <div class="whitespace-pre-wrap wrap-break-word">
          {message.content ?? ""}
        </div>
      {:else}
        <div class="whitespace-pre-wrap wrap-break-word line-clamp-6">
          {message.content ?? ""}
        </div>
      {/if}
    </div>

    {#if isLongContent}
      <button
        type="button"
        onclick={() => (contentExpanded = !contentExpanded)}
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
